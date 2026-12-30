import type { EvidenceSubject } from "@arkwarden/attest/envelope";
import { TOOL_NAME, VEX_FILE } from "#app/brand";
import { evidenceForEgress } from "#app/mcp/terraform/egressRedaction";
import { deterministicUuid } from "#app/mcp/terraform/oscal";
import type { SignatureMetadata } from "#app/mcp/terraform/signing";
import {
  type ConcernVerificationStatus,
  concernVerificationStatus,
} from "#app/mcp/terraform/verification";
import type { Concern, Severity } from "#app/scan/index";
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

const SUBJECT_REF = "arkwarden:workspace";

const HONESTY_NOTE =
  "Indicative, scanner-derived VEX from a deterministic rule-pack — statuses are code-verified " +
  "only. `not_affected` is never emitted: an unfired control is a coverage gap, not a clearance.";

/** the five-status verdict → CycloneDX impact-analysis state (honest subset). */
export function vexAnalysisState(status: ConcernVerificationStatus): VexAnalysisState {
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
      description: evidenceForEgress(c),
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
        { name: "arkwarden:concern_id", value: c.id },
        { name: "arkwarden:file", value: file },
        { name: "arkwarden:line", value: String(c.location.line ?? "") },
        { name: "arkwarden:verification_status", value: status },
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
        { name: "arkwarden:honesty", value: HONESTY_NOTE },
        ...(args.signature
          ? [
              {
                name: "arkwarden:signature:algorithm",
                value: args.signature.algorithm,
              },
              {
                name: "arkwarden:signature:public_key",
                value: args.signature.public_key,
              },
              {
                name: "arkwarden:signature:fingerprint_sha256",
                value: args.signature.fingerprint_sha256,
              },
              {
                name: "arkwarden:signature:detached_signature",
                value: args.signature.detached_signature,
              },
            ]
          : []),
      ],
    },
    components: [...fileRefs.values()].sort((a, b) => a.name.localeCompare(b.name)),
    vulnerabilities,
  };
}
