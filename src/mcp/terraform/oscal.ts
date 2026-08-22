/**
 * Strict OSCAL Assessment Results emitter (the buyer-gated follow-up to the
 * Infraweaver-native evidence bundle in [[evidence]]).
 *
 * The native bundle is Infraweaver's own schema; this renders the SAME assessment as
 * NIST **OSCAL 1.1.2 Assessment Results** JSON, so a buyer whose GRC tooling
 * imports OSCAL (compliance-trestle / C2P / Auditree) can ingest it directly. It
 * is INDICATIVE (crosswalk-derived, no formal assessment plan) and honest: every
 * open concern becomes a `not-satisfied` finding against the control objective it
 * touches — we never synthesise a `satisfied` we can't code-verify.
 *
 * Determinism: UUIDs are name-based (a sha256 of stable seeds, formatted as a v5
 * UUID), so the same inputs + `generatedAt` always produce byte-identical output —
 * matching the pure stance of the evidence builder, and keeping diffs meaningful.
 */
import { createHash } from "node:crypto";
import type { EvidenceSubject } from "@infraweaver-io/attest/envelope";
import { OSCAL_FILE, PRODUCT_NAME } from "#app/brand";
import type { AssessmentScorecard } from "#app/mcp/assess";
import type { CrosswalkReport } from "#app/mcp/crosswalk";
import packageJson from "#package.json" with { type: "json" };

export const OSCAL_VERSION = "1.1.2" as const;

const INDICATIVE_REMARK =
  "Indicative, crosswalk-derived assessment from a deterministic starter rule-pack — " +
  "NOT a formal OSCAL assessment against an authored assessment plan. Statuses are " +
  "code-verified only; absence of a finding is not proof of compliance.";

interface OscalProp {
  name: string;
  value: string;
  ns?: string;
}

interface OscalObservation {
  uuid: string;
  title: string;
  description: string;
  methods: string[];
  collected: string;
  "relevant-evidence"?: { description: string }[];
}

interface OscalFinding {
  uuid: string;
  title: string;
  description: string;
  target: {
    type: "objective-id";
    "target-id": string;
    status: { state: "satisfied" | "not-satisfied"; reason?: string };
  };
  "related-observations"?: { "observation-uuid": string }[];
  props?: OscalProp[];
}

export interface OscalAssessmentResults {
  "assessment-results": {
    uuid: string;
    metadata: {
      title: string;
      "last-modified": string;
      version: string;
      "oscal-version": typeof OSCAL_VERSION;
      props: OscalProp[];
      remarks: string;
    };
    "import-ap": { href: string; remarks: string };
    results: Array<{
      uuid: string;
      title: string;
      description: string;
      start: string;
      "reviewed-controls": {
        "control-selections": Array<{
          "include-controls"?: { "control-id": string }[];
          "include-all"?: Record<string, never>;
        }>;
      };
      observations: OscalObservation[];
      findings: OscalFinding[];
    }>;
  };
}

const NS = "https://infraweaver.io/ns/oscal";

/** name-based (v5-shaped) UUID from a seed, so output is reproducible.
 * Shared with the CycloneDX VEX emitter ([[vex]]) — both artefacts keep the
 * pure/deterministic stance of the evidence builder. */
export function deterministicUuid(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex").slice(0, 32).split("");
  hex[12] = "5"; // version 5 (name-based)
  hex[16] = ((Number.parseInt(hex[16] ?? "0", 16) & 0x3) | 0x8).toString(16); // RFC 4122 variant
  const u = hex.join("");
  return `${u.slice(0, 8)}-${u.slice(8, 12)}-${u.slice(12, 16)}-${u.slice(16, 20)}-${u.slice(20, 32)}`;
}

function subjectLabel(s: EvidenceSubject): string {
  return s.repo ? `${s.repo}${s.ref ? `@${s.ref}` : ""}` : s.scanned_dir;
}

/**
 * Build a strict OSCAL 1.1.2 Assessment Results document from an assessment's
 * scorecard + crosswalk. Pure (clock/identity passed in). Each crosswalk entry
 * (an open concern) yields one observation and one `not-satisfied` finding per
 * control objective it maps to; the finding's verification status + severity ride
 * as props so an OSCAL consumer keeps the five-status nuance.
 */
export function buildOscalAssessmentResults(args: {
  scorecard: AssessmentScorecard;
  crosswalk: CrosswalkReport;
  subject: EvidenceSubject;
  generatedAt: string;
  version?: string;
}): OscalAssessmentResults {
  const { scorecard, crosswalk, subject, generatedAt } = args;
  const label = subjectLabel(subject);
  const seed = `${subject.commit ?? subject.scanned_dir}|${generatedAt}`;

  const observations: OscalObservation[] = [];
  const findings: OscalFinding[] = [];
  const controlIds = new Set<string>();

  for (const e of crosswalk.entries) {
    const obsUuid = deterministicUuid(`obs|${seed}|${e.concern_id}`);
    observations.push({
      uuid: obsUuid,
      title: `${e.rule_id} (${e.concern_id})`,
      description: `Scanner finding ${e.rule_id} mapped via the indicative crosswalk.`,
      methods: ["TEST"], // automated scanner evidence
      collected: generatedAt,
    });
    for (const c of e.controls) {
      controlIds.add(c.control);
      findings.push({
        uuid: deterministicUuid(`finding|${seed}|${e.concern_id}|${c.framework}|${c.control}`),
        title: `${c.control} — ${c.title}`,
        description: `${e.rule_id} indicates control "${c.title}" (${c.framework}) is not satisfied.`,
        target: {
          type: "objective-id",
          "target-id": c.control,
          status: { state: "not-satisfied", reason: e.status },
        },
        "related-observations": [{ "observation-uuid": obsUuid }],
        props: [
          { name: "verification-status", value: e.status, ns: NS },
          { name: "framework", value: c.framework, ns: NS },
        ],
      });
    }
  }

  const includeControls = [...controlIds].sort().map((id) => ({ "control-id": id }));

  return {
    "assessment-results": {
      uuid: deterministicUuid(`ar|${seed}`),
      metadata: {
        title: `${PRODUCT_NAME} indicative compliance assessment — ${label}`,
        "last-modified": generatedAt,
        version: args.version ?? packageJson.version,
        "oscal-version": OSCAL_VERSION,
        props: [
          { name: "marking", value: "indicative", ns: NS },
          { name: "posture", value: scorecard.posture, ns: NS },
        ],
        remarks: INDICATIVE_REMARK,
      },
      "import-ap": {
        // No formal assessment plan exists; OSCAL requires import-ap, so we point
        // at a self-describing URN and explain the indicative basis in remarks.
        href: "urn:infraweaver:indicative-assessment-plan",
        remarks: INDICATIVE_REMARK,
      },
      results: [
        {
          uuid: deterministicUuid(`result|${seed}`),
          title: "Indicative assessment result",
          description: INDICATIVE_REMARK,
          start: generatedAt,
          "reviewed-controls": {
            "control-selections": [
              includeControls.length > 0
                ? { "include-controls": includeControls }
                : { "include-all": {} },
            ],
          },
          observations,
          findings,
        },
      ],
    },
  };
}

export const DEFAULT_OSCAL_PATH = `compliance/${OSCAL_FILE}`;
