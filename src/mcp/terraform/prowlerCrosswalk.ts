import { type } from "arktype";
import aws from "./prowlerCrosswalk.aws.json" with { type: "json" };
import azure from "./prowlerCrosswalk.azure.json" with { type: "json" };
import gcp from "./prowlerCrosswalk.gcp.json" with { type: "json" };

/**
 * The Prowler check → static rule crosswalk (finding-to-fix phase 2).
 *
 * A Prowler finding says a LIVE resource is wrong. After a fix, Refactor never
 * applies it, so the PR's proof is two parts: the plan changes the attribute the
 * check needs and nothing else, and the equivalent STATIC rule — a Checkov or
 * Trivy check the engine already runs — no longer fires on the new code. This
 * table is what turns the first into a statement about attributes and the second
 * into rule ids.
 *
 * Each check is one of three things, and says so:
 *
 * - `static`     — one or more existing Checkov / Trivy rules read the same
 *                  setting; `rules` names them in the scanner's own spelling.
 * - `no_rule`    — the fix is code, but no static rule reads it, so the proof is
 *                  the plan alone and the PR says so.
 * - `cloud_only` — no Terraform fixes it (a user's MFA device, a key's age): the
 *                  finding is reported and never becomes a PR.
 *
 * The data file records where the checks came from and when. A check that is not
 * in the table is neither claimed nor refused: it gets a fix target and a
 * plan-only proof. The table never invents a rule — a test pins every rule id to
 * the ids the scanners' own tables carry.
 *
 * Pure data and a lookup; nothing here reads a file at run time.
 */

const Change = type({ resource: "string", attribute: "string" });

const Check = type({
  check: "string",
  status: "'static' | 'no_rule' | 'cloud_only'",
  "rules?": "string[]",
  "change?": Change.array(),
  /** the attribute change forces the resource to be replaced. */
  "replaces?": "boolean",
  "note?": "string",
});

const Crosswalk = type({
  provider: "string",
  source: {
    project: "string",
    release: "string",
    commit: "string",
    list: "string",
    retrieved: "string",
  },
  selection: "string",
  rule_sources: { checkov: "string", trivy: "string" },
  checks: Check.array(),
});

export type CrosswalkCheck = typeof Check.infer;
export type CrosswalkFile = typeof Crosswalk.infer;

function load(raw: unknown): CrosswalkFile {
  const parsed = Crosswalk(raw);
  if (parsed instanceof type.errors) {
    throw new Error(`prowler crosswalk is malformed: ${parsed.summary}`);
  }
  return parsed;
}

/** Every provider's crosswalk: AWS, Azure and Google Cloud. */
export const PROWLER_CROSSWALKS: readonly CrosswalkFile[] = [load(aws), load(azure), load(gcp)];

const BY_CHECK: ReadonlyMap<string, CrosswalkCheck> = new Map(
  PROWLER_CROSSWALKS.flatMap((file) => file.checks.map((c) => [c.check, c] as const)),
);

/** The crosswalk entry for a Prowler check id (`metadata.event_code`), or null. */
export function crosswalkFor(checkId: string): CrosswalkCheck | null {
  return BY_CHECK.get(checkId.trim()) ?? null;
}
