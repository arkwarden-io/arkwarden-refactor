/**
 * CycloneDX 1.7 VEX emitter — the same read-only assessment as
 * [[evidence]]/[[oscal]], rendered as a Vulnerability Exploitability eXchange
 * document a downstream security scanner / SBOM consumer ingests directly.
 *
 * Honesty rules (matching the evidence bundle):
 *   - Statuses derive from the five-status verdict: a code-verified violation
 *     (`fail`) is `exploitable`; a human-decision control the engine can flag
 *     but not prove (`not-code-verifiable`) is `in_triage`. We NEVER emit
 *     `not_affected` — an unfired control is a coverage gap, not a clearance.
 *   - Deterministic: name-based UUIDs (the v5-from-sha256 helper shared with
 *     [[oscal]]), clock passed in — same inputs ⇒ byte-identical output.
 *   - Scanner rule ids ride in `id`/`source`; file/line in the affected `file`
 *     components + per-vulnerability properties.
 *
 * Signed via [[signing]] when INFRAWEAVER_SIGNING_KEY is present, exactly like
 * the evidence bundle (detached `.sig` beside the file).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { type } from "arktype";
import { PRODUCT_NAME, TOOL_NAME, VEX_FILE } from "#app/brand";
import { runAssessmentPipeline } from "#app/mcp/assess";
import type { LocalToolContext } from "#app/mcp/localContext";
import { resolveWithinCwd } from "#app/mcp/pathSafety";
import { execute, tool, toolOk } from "#app/mcp/shared";
import type { EvidenceSubject } from "#app/mcp/terraform/evidence";
import {
  buildInTotoStatement,
  keylessBundlePath,
  keylessSigningPossible,
  keylessSignStatement,
} from "#app/mcp/terraform/keyless";
import { deterministicUuid } from "#app/mcp/terraform/oscal";
import {
  loadSigningKey,
  type SignatureMetadata,
  signatureMetadata,
  signBytes,
} from "#app/mcp/terraform/signing";
import type { Concern, Severity } from "#app/mcp/terraform/types";
import {
  type ConcernVerificationStatus,
  concernVerificationStatus,
} from "#app/mcp/terraform/verification";
import { log } from "#app/utils/cli";
import { githubContext } from "#app/utils/env";
import { redactSecrets } from "#app/utils/redact";
import packageJson from "#package.json" with { type: "json" };

/**
 * The spec version emitted. CycloneDX 1.7 is ECMA-424 2nd edition — the version
 * SBOM/VEX consumers standardise on, so emitting 1.6 would date the artefact.
 *
 * The document deliberately stays inside the 1.6 STRUCTURAL SUBSET: every field
 * used here exists in both schemas, so a 1.6-only consumer still parses it.
 * `vex.test.ts` validates the same bytes against both schema fixtures, which is
 * what turns that from an intention into a guarantee.
 *
 * The signing path is untouched by this: signatures cover the exact bytes on
 * disk, not the schema they conform to.
 */
export const CYCLONEDX_SPEC_VERSION = "1.7" as const;

/** The older spec version the emitted document remains parseable as. */
export const CYCLONEDX_COMPATIBLE_SPEC_VERSION = "1.6" as const;
export const DEFAULT_VEX_PATH = `compliance/${VEX_FILE}`;

/** CycloneDX impact-analysis states this emitter may produce. `not_affected`
 * is deliberately NOT in this union: absence of a finding is not proof, so an
 * unfired control never becomes a clearance. */
export type VexAnalysisState = "exploitable" | "in_triage";

interface VexProperty {
  name: string;
  value: string;
}

interface VexComponent {
  type: "file";
  "bom-ref": string;
  name: string;
}

interface VexVulnerability {
  "bom-ref": string;
  /** the scanner's rule id (trivy AVD-*, checkov CKV_*, tflint rule…). */
  id: string;
  source: { name: string };
  description: string;
  ratings: { severity: Severity; method: "other" }[];
  analysis: {
    state: VexAnalysisState;
    detail: string;
  };
  affects: { ref: string }[];
  properties: VexProperty[];
}

export interface CycloneDxVexDocument {
  bomFormat: "CycloneDX";
  specVersion: typeof CYCLONEDX_SPEC_VERSION;
  serialNumber: string;
  version: number;
  metadata: {
    timestamp: string;
    tools: {
      components: {
        type: "application";
        name: typeof TOOL_NAME;
        version: string;
      }[];
    };
    component: { type: "application"; "bom-ref": string; name: string };
    properties: VexProperty[];
  };
  components: VexComponent[];
  vulnerabilities: VexVulnerability[];
}

const SUBJECT_REF = "infraweaver:workspace";

const HONESTY_NOTE =
  "Indicative, scanner-derived VEX from a deterministic rule-pack — statuses are code-verified " +
  "only. `not_affected` is never emitted: an unfired control is a coverage gap, not a clearance.";

/** the five-status verdict → CycloneDX impact-analysis state (honest subset). */
export function vexAnalysisState(
  status: ConcernVerificationStatus,
): VexAnalysisState {
  return status === "fail" ? "exploitable" : "in_triage";
}

function subjectName(s: EvidenceSubject): string {
  return s.repo ? `${s.repo}${s.ref ? `@${s.ref}` : ""}` : s.scanned_dir;
}

/**
 * Build the CycloneDX 1.7 VEX document from the assessment's OPEN concerns.
 * Pure (clock/identity passed in); UUIDs are name-based, seeded like the OSCAL
 * emitter — same inputs ⇒ identical bytes (the seed includes the generation
 * timestamp, so ids are stable per generation, not across wall-clock re-runs).
 * One vulnerability per concern; each affected file becomes a `file` component
 * the vulnerability `affects` by bom-ref. When `signature` is supplied the
 * public key + fingerprint are embedded in the document's metadata properties
 * (inside the signed bytes), so a consumer holding only the artefact + `.sig`
 * can verify it offline — the same self-contained contract as the evidence
 * bundle.
 */
export function buildVexDocument(args: {
  concerns: Concern[];
  subject: EvidenceSubject;
  generatedAt: string;
  version?: string;
  signature?: SignatureMetadata | null;
}): CycloneDxVexDocument {
  const { concerns, subject, generatedAt } = args;
  const seed = `${subject.commit ?? subject.scanned_dir}|${generatedAt}`;

  const fileRefs = new Map<string, VexComponent>();
  const vulnerabilities: VexVulnerability[] = [];
  for (const c of concerns) {
    const file = c.location.file.replace(/\\/g, "/").replace(/^\.\//, "");
    const fileRef = `file:${file}`;
    if (!fileRefs.has(fileRef)) {
      fileRefs.set(fileRef, { type: "file", "bom-ref": fileRef, name: file });
    }
    const { status, reason } = concernVerificationStatus(c);
    const state = vexAnalysisState(status);
    vulnerabilities.push({
      "bom-ref": deterministicUuid(`vex|${seed}|${c.id}`),
      id: c.rule_id,
      source: { name: c.source },
      // LLM02: evidence + suppression reason are repo/agent-derived — redact before
      // they land in the signed, downstream-ingested VEX document.
      description: redactSecrets(c.evidence),
      ratings: [{ severity: c.severity, method: "other" }],
      analysis: {
        state,
        detail: redactSecrets(
          state === "exploitable"
            ? `code-verified violation (five-status verdict: ${status})`
            : `needs human/process evidence — IaC cannot prove it (five-status verdict: ${status}${reason ? `; ${reason}` : ""})`,
        ),
      },
      affects: [{ ref: fileRef }],
      properties: [
        { name: "infraweaver:concern_id", value: c.id },
        { name: "infraweaver:file", value: file },
        { name: "infraweaver:line", value: String(c.location.line ?? "") },
        { name: "infraweaver:verification_status", value: status },
      ],
    });
  }

  return {
    bomFormat: "CycloneDX",
    specVersion: CYCLONEDX_SPEC_VERSION,
    serialNumber: `urn:uuid:${deterministicUuid(`vex-serial|${seed}`)}`,
    version: 1,
    metadata: {
      timestamp: generatedAt,
      tools: {
        components: [
          {
            type: "application",
            name: TOOL_NAME,
            version: args.version ?? packageJson.version,
          },
        ],
      },
      component: {
        type: "application",
        "bom-ref": SUBJECT_REF,
        name: subjectName(subject),
      },
      properties: [
        { name: "infraweaver:honesty", value: HONESTY_NOTE },
        ...(args.signature
          ? [
              {
                name: "infraweaver:signature:algorithm",
                value: args.signature.algorithm,
              },
              {
                name: "infraweaver:signature:public_key",
                value: args.signature.public_key,
              },
              {
                name: "infraweaver:signature:fingerprint_sha256",
                value: args.signature.fingerprint_sha256,
              },
              {
                name: "infraweaver:signature:detached_signature",
                value: args.signature.detached_signature,
              },
            ]
          : []),
      ],
    },
    components: [...fileRefs.values()].sort((a, b) =>
      a.name.localeCompare(b.name),
    ),
    vulnerabilities,
  };
}

export const TerraformEmitVexParams = type({
  "output_path?": type.string.describe(
    `where to write the CycloneDX VEX (default: ./${DEFAULT_VEX_PATH}). Commit it so the compliance/ path is the auditable trail.`,
  ),
  "severity_threshold?": type(
    "'critical' | 'high' | 'medium' | 'low' | 'info'",
  ).describe(
    "minimum severity to include (default: the run's configured threshold, else low).",
  ),
});

export function TerraformEmitVexTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_emit_vex",
    description:
      `Emit the read-only assessment as a CYCLONEDX ${CYCLONEDX_SPEC_VERSION} VEX document (default ` +
      `\`${DEFAULT_VEX_PATH}\`) — the same open concerns as \`terraform_emit_evidence\`, in the ` +
      "vulnerability-exchange format a downstream SBOM/security scanner ingests directly. Each concern " +
      "becomes one `vulnerabilities[]` entry: the scanner rule id in `id`/`source`, file/line in the " +
      "affected `file` component + properties, and an HONEST `analysis.state` from the five-status verdict " +
      "(`exploitable` for a code-verified violation, `in_triage` for a human-decision control) — " +
      "`not_affected` is NEVER emitted for an unfired control. UUIDs are name-based (deterministic for " +
      "the same commit + generation time); when INFRAWEAVER_SIGNING_KEY is set the document is signed " +
      "(detached Ed25519 `.sig` beside the file, public key + fingerprint embedded in the metadata " +
      "properties so it verifies offline). It NEVER modifies Terraform or opens a PR. Pairs with " +
      `\`terraform_emit_evidence\` (${PRODUCT_NAME}'s own schema) and \`terraform_emit_oscal\` (GRC import).`,
    parameters: TerraformEmitVexParams,
    execute: execute(async ({ output_path, severity_threshold }) => {
      const configured = ctx.payload.severityThreshold as Severity | undefined;
      const threshold: Severity = severity_threshold ?? configured ?? "low";
      const { cwd, open } = runAssessmentPipeline(ctx, threshold);

      // SECURITY: confine the agent-supplied path to the workspace (same guard
      // as terraform_emit_evidence / terraform_emit_sarif).
      const target = resolveWithinCwd(cwd, output_path ?? DEFAULT_VEX_PATH);
      // load (and validate) the key BEFORE any bytes hit disk — a set-but-
      // malformed key must fail the tool without leaving an unsigned artefact
      // behind for a retry/later step to pick up (same order as evidence.ts).
      const signingKey = loadSigningKey();
      const sigPath = `${target}.sig`;
      const gh = githubContext();
      const doc = buildVexDocument({
        concerns: open,
        subject: {
          scanned_dir: cwd,
          repo: gh.repository,
          ref: gh.refName,
          commit: gh.sha,
        },
        generatedAt: new Date().toISOString(),
        signature: signingKey
          ? signatureMetadata(signingKey, basename(sigPath))
          : null,
      });
      const bytes = `${JSON.stringify(doc, null, 2)}\n`;
      // the default compliance/ dir may not exist yet on a first run.
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
      // same signing contract as the evidence bundle: detached signature over
      // the exact bytes the artefact holds on disk.
      if (signingKey)
        writeFileSync(sigPath, `${signBytes(bytes, signingKey)}\n`);

      // Second tier: keyless Sigstore attestation of the VEX (opt-in, CI-only,
      // best-effort — same contract as terraform_emit_evidence). Binds the exact
      // VEX bytes to the workflow OIDC identity, logged to Rekor.
      let keylessBundleFile: string | undefined;
      if (keylessSigningPossible()) {
        try {
          const statement = buildInTotoStatement({
            subjectName: basename(target),
            artifactBytes: bytes,
            predicate: {
              spec_version: CYCLONEDX_SPEC_VERSION,
              vulnerabilities: doc.vulnerabilities.length,
              generated_at: doc.metadata.timestamp,
              subject: { repo: gh.repository, ref: gh.refName, commit: gh.sha },
            },
          });
          const sigstoreBundle = await keylessSignStatement(statement);
          keylessBundleFile = keylessBundlePath(target);
          writeFileSync(
            keylessBundleFile,
            `${JSON.stringify(sigstoreBundle, null, 2)}\n`,
          );
          log.info(
            `» terraform_emit_vex: keyless Sigstore attestation → ${keylessBundleFile}`,
          );
        } catch (e) {
          log.warning(
            `» terraform_emit_vex: keyless signing failed (VEX still emitted): ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
      log.info(
        `» terraform_emit_vex: ${doc.vulnerabilities.length} vulnerability statement(s) → ${target}` +
          (signingKey
            ? ` (signed ed25519, key ${signingKey.fingerprint.slice(0, 16)}…)`
            : ""),
      );
      return toolOk({
        output_path: target,
        vulnerabilities: doc.vulnerabilities.length,
        spec_version: CYCLONEDX_SPEC_VERSION,
        signed: signingKey !== null,
        ...(signingKey
          ? {
              signature_path: sigPath,
              key_fingerprint_sha256: signingKey.fingerprint,
            }
          : {}),
        keyless_signed: keylessBundleFile !== undefined,
        ...(keylessBundleFile
          ? { keyless_bundle_path: keylessBundleFile }
          : {}),
        note: `${basename(target)} is CycloneDX ${CYCLONEDX_SPEC_VERSION} (ECMA-424 2nd ed.), written inside the ${CYCLONEDX_COMPATIBLE_SPEC_VERSION} structural subset so older consumers still parse it — attach it to the compliance trail or feed it to an SBOM-aware scanner.`,
      });
    }),
  });
}
