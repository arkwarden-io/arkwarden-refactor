import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { type } from "arktype";
import { type AssessmentScorecard, runAssessmentPipeline } from "#app/mcp/assess";
import type { CrosswalkReport } from "#app/mcp/crosswalk";
import type { LocalToolContext } from "#app/mcp/localContext";
import { resolveWithinCwd } from "#app/mcp/pathSafety";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { collectWorkspaceProvenance, type ModuleProvenance } from "#app/mcp/terraform/refactor";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import {
  buildInTotoStatement,
  keylessBundlePath,
  keylessSignStatement,
  keylessSigningPossible,
} from "#app/mcp/terraform/keyless";
import {
  loadSigningKey,
  type SignatureMetadata,
  signatureMetadata,
  signBytes,
} from "#app/mcp/terraform/signing";
import { type Concern, concernKeyOf, type Severity } from "#app/mcp/terraform/types";
import {
  VERIFICATION_STATUS_LABEL,
  type VerificationStatus,
  type VerificationSummary,
} from "#app/mcp/terraform/verification";
import { log } from "#app/utils/cli";
import { githubContext } from "#app/utils/env";
import packageJson from "#package.json" with { type: "json" };

/**
 * Backend-free compliance evidence bundle (the WS4a wedge — an auditor-facing
 * artifact the OSS action can emit with **zero cloud and no backend**, committed
 * to a `compliance/` path). It packages the read-only assessment — posture,
 * per-control statements with their five-status verdict ([[verification]]), the
 * crosswalk index, and the scanner coverage — into one deterministic JSON file.
 *
 * SCHEMA / HONESTY: this is Terramend's OWN structured schema, NOT OSCAL. A
 * strict OSCAL (or compliance-trestle / C2P) emitter is a deliberate follow-up,
 * gated on a buyer who actually needs OSCAL — emitting OSCAL nobody consumes is
 * cost without value. The bundle is INDICATIVE alignment guidance, never an audit
 * verdict, and it never claims `pass` for an unfired control (absence of a
 * finding is not proof). Pure builder + a thin file-writing tool.
 */

// v0.2 was ADDITIVE over v0.1 (the `signature` field — Ed25519 signing metadata,
// or an explicit null when no signing key is configured — see [[signing]]).
// v0.3 is ADDITIVE over v0.2: each control statement gains `concern_key`, the
// line-independent anchor (sha1(source|rule|file)) that stays stable across a fix
// that shifts lines — the deep-link key a dashboard finding uses to locate its
// entry in this bundle. Every prior field is unchanged, so older consumers parse.
export const EVIDENCE_SCHEMA = "terramend-evidence/v0.3" as const;
export const DEFAULT_EVIDENCE_PATH = "compliance/terramend-evidence.json";

export interface EvidenceControlStatement {
  concern_id: string;
  /** line-independent anchor (sha1(source|rule|file), see `concernKeyOf`) — the
   * stable deep-link key into this bundle: a dashboard finding carries the same
   * key, so its entry here is locatable even after a fix shifts line numbers.
   * Absent when the backing concern wasn't supplied to the builder. */
  concern_key?: string | undefined;
  rule_id: string;
  /** the five-status verdict for this statement (fail / not-code-verifiable). */
  status: VerificationStatus;
  severity?: string | undefined;
  file?: string | undefined;
  line?: number | null | undefined;
  controls: { framework: string; control: string; title: string }[];
}

/**
 * A refactor's evidence statement — emitted only for a refactor run. Carries the
 * verdict, the equivalence sub-results that BACK it (when a keys-free proof ran),
 * the adopted-module provenance, and — per §8 — BOTH what it asserts and what it
 * explicitly does NOT. A `proposed-unproven` verdict (a b.4 third-party adoption
 * shipped without a plan) asserts nothing about runtime behaviour.
 */
export interface EvidenceRefactorStatement {
  verdict: "equivalence-proven" | "equivalence-failed" | "proposed-unproven";
  equivalence?:
    | {
        resource_set_preserved: boolean;
        arguments_preserved: boolean;
        moves_exhaustive: boolean;
        moves_detected: number;
        uncovered_moves: number;
        validate_passed: boolean;
        fmt_clean: boolean;
      }
    | undefined;
  /** every external module the config adopts, with its pinned version (provenance
   * discipline — the analog to a SHA-pinned action). */
  module_provenance: ModuleProvenance[];
  /** true when the change is proposed but unproven — the unmissable b.4 marker. */
  proposed_unproven: boolean;
  asserts: string;
  does_not_assert: string;
}

/** the equivalence sub-results buildRefactorStatement reads (the shape recorded
 * in `scanSession.refactorEquivalence`). */
export interface RefactorEquivalenceInput {
  equivalent: boolean;
  resource_set_equivalent: boolean;
  arg_names_equivalent: boolean;
  moves_exhaustive: boolean;
  moves_detected: number;
  validate_passed: boolean;
  fmt_clean: boolean;
  uncovered_moves: { from: string; to: string }[];
}

/**
 * Build the refactor evidence statement (pure). Returns undefined when nothing
 * refactor-related happened (no equivalence proof, not a proposed-unproven b.4,
 * no external module) so the bundle omits the section entirely. Terramend asserts
 * only what the inputs prove — a failed or absent proof asserts nothing.
 */
export function buildRefactorStatement(args: {
  equivalence?: RefactorEquivalenceInput | undefined;
  provenance: ModuleProvenance[];
  proposedUnproven: boolean;
}): EvidenceRefactorStatement | undefined {
  const { equivalence, provenance, proposedUnproven } = args;
  if (!equivalence && !proposedUnproven && provenance.length === 0) return undefined;

  let verdict: EvidenceRefactorStatement["verdict"];
  let asserts: string;
  let doesNotAssert: string;
  if (equivalence?.equivalent) {
    verdict = "equivalence-proven";
    asserts =
      "structure changed, behaviour preserved — same resource set, identical arguments, every relocation covered by a `moved {}` block, terraform validate + fmt clean.";
    doesNotAssert =
      "that unrelated resources are correct or the configuration is otherwise optimal; completeness is never claimed.";
  } else if (equivalence) {
    verdict = "equivalence-failed";
    asserts =
      "nothing — the equivalence proof did NOT pass, so this change must not be treated as behaviour-preserving.";
    doesNotAssert = "behaviour-equivalence (the proof failed; see the run reasons).";
  } else {
    // proposed-unproven b.4 (or provenance recorded with no proof context).
    verdict = "proposed-unproven";
    asserts =
      "nothing about runtime behaviour — this third-party-module adoption is PROPOSED only and was not verified against a plan.";
    doesNotAssert =
      "behaviour-equivalence (it alters behaviour and is not claimed equivalent); no terraform plan was run.";
  }

  return {
    verdict,
    equivalence: equivalence
      ? {
          resource_set_preserved: equivalence.resource_set_equivalent,
          arguments_preserved: equivalence.arg_names_equivalent,
          moves_exhaustive: equivalence.moves_exhaustive,
          moves_detected: equivalence.moves_detected,
          uncovered_moves: equivalence.uncovered_moves.length,
          validate_passed: equivalence.validate_passed,
          fmt_clean: equivalence.fmt_clean,
        }
      : undefined,
    module_provenance: provenance,
    proposed_unproven: verdict === "proposed-unproven",
    asserts,
    does_not_assert: doesNotAssert,
  };
}

export interface EvidenceBundle {
  /** Terramend's own schema id — explicitly NOT OSCAL (see module note). */
  schema: typeof EVIDENCE_SCHEMA;
  /** caller-supplied ISO timestamp (kept out of the builder so it stays pure). */
  generated_at: string;
  tool: { name: "terramend"; version: string };
  subject: {
    scanned_dir: string;
    repo?: string | undefined;
    ref?: string | undefined;
    commit?: string | undefined;
  };
  posture: AssessmentScorecard["posture"];
  summary: {
    total: number;
    by_severity: AssessmentScorecard["by_severity"];
    verification: VerificationSummary["counts"];
  };
  /** one statement per mapped concern, each carrying its status + controls. */
  control_statements: EvidenceControlStatement[];
  /** which scanners code-verified vs which were inconclusive (coverage gaps). */
  coverage: VerificationSummary["coverage"];
  crosswalk: {
    version: string;
    reviewed: string;
    by_framework: CrosswalkReport["by_framework"];
  };
  /** the five-status legend, so the bundle is self-describing for an assessor. */
  legend: Record<VerificationStatus, string>;
  /** present only on a refactor run — the equivalence/proposed-unproven statement
   * with the proof that backs it (omitted entirely otherwise). */
  refactor?: EvidenceRefactorStatement | undefined;
  /** Ed25519 signing metadata (public key + fingerprint + the sibling `.sig`
   * carrying the detached signature over this file's exact bytes), or an
   * explicit null when no TERRAMEND_SIGNING_KEY is configured — never fake. */
  signature: SignatureMetadata | null;
  disclaimer: string;
}

const DISCLAIMER =
  "Indicative alignment guidance from a deterministic starter rule-pack — NOT an " +
  "audit verdict. Statuses are code-verified only; an inconclusive check is a " +
  "coverage gap (not a pass) and absence of a finding is not proof of compliance.";

export interface EvidenceSubject {
  scanned_dir: string;
  repo?: string | undefined;
  ref?: string | undefined;
  commit?: string | undefined;
}

/**
 * Build the evidence bundle from an assessment's scorecard + crosswalk. Pure —
 * `generatedAt` and the subject identifiers are passed in so the same inputs
 * always produce the same bytes (and tests don't need a clock). Control
 * statements come from the crosswalk entries (which already carry the
 * verification status), enriched with the concern's severity/location when the
 * scanned concerns are supplied (the crosswalk entry itself carries neither).
 */
export function buildEvidenceBundle(args: {
  scorecard: AssessmentScorecard;
  crosswalk: CrosswalkReport;
  subject: EvidenceSubject;
  generatedAt: string;
  version?: string;
  /** the scanned concerns backing the crosswalk entries — the source of each
   * statement's severity/file/line enrichment. */
  concerns?: Concern[];
  refactor?: EvidenceRefactorStatement | undefined;
  /** signing metadata when a key is configured; omitted/null ⇒ explicit
   * `"signature": null` (the honest-unsigned marker). */
  signature?: SignatureMetadata | null;
}): EvidenceBundle {
  const { scorecard, crosswalk, subject, generatedAt, refactor } = args;
  const concernById = new Map((args.concerns ?? []).map((c) => [c.id, c]));
  const control_statements: EvidenceControlStatement[] = crosswalk.entries.map((e) => {
    const concern = concernById.get(e.concern_id);
    return {
      concern_id: e.concern_id,
      rule_id: e.rule_id,
      status: e.status,
      ...(concern
        ? {
            concern_key: concernKeyOf(concern),
            severity: concern.severity,
            file: concern.location.file,
            line: concern.location.line,
          }
        : {}),
      controls: e.controls,
    };
  });
  return {
    schema: EVIDENCE_SCHEMA,
    generated_at: generatedAt,
    tool: { name: "terramend", version: args.version ?? packageJson.version },
    subject,
    posture: scorecard.posture,
    summary: {
      total: scorecard.total,
      by_severity: scorecard.by_severity,
      verification: scorecard.verification.counts,
    },
    control_statements,
    coverage: scorecard.verification.coverage,
    crosswalk: {
      version: crosswalk.version,
      reviewed: crosswalk.reviewed,
      by_framework: crosswalk.by_framework,
    },
    legend: VERIFICATION_STATUS_LABEL,
    ...(refactor ? { refactor } : {}),
    signature: args.signature ?? null,
    disclaimer: DISCLAIMER,
  };
}

export const TerraformEmitEvidenceParams = type({
  "output_path?": type.string.describe(
    "where to write the evidence bundle (default: ./compliance/terramend-evidence.json in the workspace). Commit it so the compliance/ path is the auditable evidence trail.",
  ),
  "severity_threshold?": type("'critical' | 'high' | 'medium' | 'low' | 'info'").describe(
    "minimum severity to include (default: the run's configured threshold, else low).",
  ),
  "proposed_unproven?": type("boolean").describe(
    "refactor b.4 only: set true when emitting evidence for a third-party-module adoption shipped WITHOUT a plan, so the bundle records the unmissable `proposed — unproven` marker (it asserts nothing about runtime behaviour). Ignored when a keys-free equivalence proof was already recorded this run.",
  ),
});

export function TerraformEmitEvidenceTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_emit_evidence",
    description:
      "Emit a backend-free compliance EVIDENCE BUNDLE (auditor-facing JSON) for the workspace — the wedge that " +
      "produces assessor-ready evidence with no cloud and no backend. Runs the read-only assessment and writes " +
      "a deterministic bundle (default `compliance/terramend-evidence.json`): overall `posture`, per-control " +
      "statements each with a five-status verdict (fail / not-code-verifiable), the scanner `coverage` " +
      "(verified vs inconclusive), and the indicative crosswalk index. Commit the file so `compliance/` is the " +
      "auditable trail. It NEVER modifies Terraform or opens a PR. The schema is Terramend's own (not OSCAL); " +
      "the bundle is indicative alignment guidance, never an audit verdict, and never claims a pass it can't " +
      "code-verify. Pairs with `terraform_assess` (the human-readable report) and `terraform_emit_sarif`.",
    parameters: TerraformEmitEvidenceParams,
    execute: execute(async ({ output_path, severity_threshold, proposed_unproven }) => {
      const configured = ctx.payload.severityThreshold as Severity | undefined;
      const threshold: Severity = severity_threshold ?? configured ?? "low";
      const { cwd, open, scorecard, crosswalk } = runAssessmentPipeline(ctx, threshold);

      // refactor statement (omitted on a non-refactor run): the recorded keys-free
      // equivalence proof + adopted-module provenance + the proposed-unproven marker.
      const session = scanSessionOf(ctx.toolState);
      const refactor = buildRefactorStatement({
        equivalence: session.refactorEquivalence,
        provenance: collectWorkspaceProvenance(cwd),
        proposedUnproven: proposed_unproven ?? false,
      });
      // surface the proposed-unproven verdict to the Cloud report (cloudReport.ts):
      // an equivalence proof, when present, takes precedence, so only record the
      // flag when the statement actually resolved to proposed-unproven.
      if (refactor?.proposed_unproven) session.refactorProposedUnproven = true;

      // SECURITY: confine the agent-supplied path to the workspace (same guard as
      // terraform_emit_sarif) so it can't clobber arbitrary files on the runner.
      const target = resolveWithinCwd(cwd, output_path ?? DEFAULT_EVIDENCE_PATH);
      // Ed25519 signing (opt-in via TERRAMEND_SIGNING_KEY). A set-but-malformed
      // key throws here — a configured signer must never silently emit unsigned.
      const signingKey = loadSigningKey();
      const sigPath = `${target}.sig`;
      const gh = githubContext();
      const bundle = buildEvidenceBundle({
        scorecard,
        crosswalk,
        concerns: open,
        subject: {
          scanned_dir: cwd,
          repo: gh.repository,
          ref: gh.refName,
          commit: gh.sha,
        },
        generatedAt: new Date().toISOString(),
        refactor,
        signature: signingKey ? signatureMetadata(signingKey, basename(sigPath)) : null,
      });
      const bytes = `${JSON.stringify(bundle, null, 2)}\n`;
      // the default compliance/ dir may not exist yet on a first run.
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
      // detached signature over the EXACT bytes written (builder is deterministic,
      // so no canonicaliser) — verify with `terramend verify-evidence`.
      if (signingKey) writeFileSync(sigPath, `${signBytes(bytes, signingKey)}\n`);

      // Second tier: keyless Sigstore attestation (opt-in via TERRAMEND_KEYLESS_SIGNING,
      // CI-only). Best-effort — a Fulcio/Rekor failure logs and leaves the evidence
      // (+ Ed25519 sig) intact rather than aborting the emit. The in-toto statement's
      // subject is this file (by sha256 digest), so the attestation binds the exact
      // bytes to the workflow's OIDC identity, auditable in the public Rekor log.
      let keylessBundleFile: string | undefined;
      if (keylessSigningPossible()) {
        try {
          const statement = buildInTotoStatement({
            subjectName: basename(target),
            artifactBytes: bytes,
            predicate: {
              posture: bundle.posture,
              control_statements: bundle.control_statements.length,
              verification: bundle.summary.verification,
              tool: bundle.tool,
              generated_at: bundle.generated_at,
              subject: bundle.subject,
            },
          });
          const sigstoreBundle = await keylessSignStatement(statement);
          keylessBundleFile = keylessBundlePath(target);
          writeFileSync(keylessBundleFile, `${JSON.stringify(sigstoreBundle, null, 2)}\n`);
          log.info(`» terraform_emit_evidence: keyless Sigstore attestation → ${keylessBundleFile}`);
        } catch (e) {
          log.warning(
            `» terraform_emit_evidence: keyless signing failed (evidence still emitted): ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
      log.info(
        `» terraform_emit_evidence: ${scorecard.posture} — ${bundle.control_statements.length} control statement(s) → ${target}` +
          (signingKey
            ? ` (signed ed25519, key ${signingKey.fingerprint.slice(0, 16)}…)`
            : " (unsigned — no TERRAMEND_SIGNING_KEY)"),
      );
      return toolOk({
        output_path: target,
        posture: bundle.posture,
        statements: bundle.control_statements.length,
        verification: bundle.summary.verification,
        ...(bundle.refactor ? { refactor_verdict: bundle.refactor.verdict } : {}),
        signed: signingKey !== null,
        ...(signingKey
          ? { signature_path: sigPath, key_fingerprint_sha256: signingKey.fingerprint }
          : {}),
        keyless_signed: keylessBundleFile !== undefined,
        ...(keylessBundleFile ? { keyless_bundle_path: keylessBundleFile } : {}),
      });
    }),
  });
}
