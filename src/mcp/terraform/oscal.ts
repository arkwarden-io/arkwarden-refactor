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
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type } from "arktype";
import { OSCAL_FILE, PRODUCT_NAME } from "#app/brand";
import {
  type AssessmentScorecard,
  runAssessmentPipeline,
} from "#app/mcp/assess";
import type { CrosswalkReport } from "#app/mcp/crosswalk";
import type { LocalToolContext } from "#app/mcp/localContext";
import { resolveWithinCwd } from "#app/mcp/pathSafety";
import { execute, tool, toolOk } from "#app/mcp/shared";
import type { EvidenceSubject } from "#app/mcp/terraform/evidence";
import type { Severity } from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";
import { githubContext } from "#app/utils/env";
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

const NS = "https://infraweaver.dev/ns/oscal";

/** name-based (v5-shaped) UUID from a seed, so output is reproducible.
 * Shared with the CycloneDX VEX emitter ([[vex]]) — both artefacts keep the
 * pure/deterministic stance of the evidence builder. */
export function deterministicUuid(seed: string): string {
  const hex = createHash("sha256")
    .update(seed)
    .digest("hex")
    .slice(0, 32)
    .split("");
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
        uuid: deterministicUuid(
          `finding|${seed}|${e.concern_id}|${c.framework}|${c.control}`,
        ),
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

  const includeControls = [...controlIds]
    .sort()
    .map((id) => ({ "control-id": id }));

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

export const TerraformEmitOscalParams = type({
  "output_path?": type.string.describe(
    `where to write the OSCAL Assessment Results (default: ./${DEFAULT_OSCAL_PATH}). Commit it so the compliance/ path is the auditable, GRC-importable trail.`,
  ),
  "severity_threshold?": type(
    "'critical' | 'high' | 'medium' | 'low' | 'info'",
  ).describe(
    "minimum severity to include (default: the run's configured threshold, else low).",
  ),
});

export function TerraformEmitOscalTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_emit_oscal",
    description:
      "Emit the read-only assessment as strict NIST OSCAL 1.1.2 ASSESSMENT RESULTS JSON (default " +
      `\`${DEFAULT_OSCAL_PATH}\`) — the same indicative crosswalk assessment as ` +
      "`terraform_emit_evidence`, but in the format a GRC tool that imports OSCAL (compliance-trestle / C2P / " +
      "Auditree) ingests directly. Every open concern becomes a `not-satisfied` finding against the control " +
      "objective it touches, with its five-status verdict carried as a prop; UUIDs are deterministic so " +
      "re-runs diff cleanly. It NEVER modifies Terraform or opens a PR, and is INDICATIVE (crosswalk-derived, " +
      "no formal assessment plan) — never an audit verdict and never a satisfied it can't code-verify. Use " +
      "this only when a buyer's GRC tooling actually consumes OSCAL; otherwise `terraform_emit_evidence` is lighter.",
    parameters: TerraformEmitOscalParams,
    execute: execute(async ({ output_path, severity_threshold }) => {
      const configured = ctx.payload.severityThreshold as Severity | undefined;
      const threshold: Severity = severity_threshold ?? configured ?? "low";
      const { cwd, scorecard, crosswalk } = runAssessmentPipeline(
        ctx,
        threshold,
      );

      // SECURITY: confine the agent-supplied path to the workspace (same guard as
      // terraform_emit_evidence / terraform_emit_sarif).
      const target = resolveWithinCwd(cwd, output_path ?? DEFAULT_OSCAL_PATH);
      const gh = githubContext();
      const doc = buildOscalAssessmentResults({
        scorecard,
        crosswalk,
        subject: {
          scanned_dir: cwd,
          repo: gh.repository,
          ref: gh.refName,
          commit: gh.sha,
        },
        generatedAt: new Date().toISOString(),
      });
      // the default compliance/ dir may not exist yet on a first run.
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `${JSON.stringify(doc, null, 2)}\n`);
      const result = doc["assessment-results"].results[0];
      const findings = result?.findings.length ?? 0;
      log.info(
        `» terraform_emit_oscal: ${scorecard.posture} — ${findings} OSCAL finding(s) → ${target}`,
      );
      return toolOk({
        output_path: target,
        posture: scorecard.posture,
        findings,
        oscal_version: OSCAL_VERSION,
      });
    }),
  });
}
