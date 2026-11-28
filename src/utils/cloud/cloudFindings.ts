import { createHash } from "node:crypto";
import type { Severity as WireSeverity } from "@infraweaver-io/report-contract/enums";
import { capWire, WIRE_LIMITS } from "@infraweaver-io/report-contract/limits";
import { type CloudRef, ruleToken } from "#app/mcp/terraform/cspm";
import type { ScanSession } from "#app/mcp/terraform/scanSession";

/**
 * The live-cloud findings of a Cloud report, beyond the concerns of the scan.
 *
 * A concern carries the scanner's own finding id (`uid`), its resource and what Import says of it
 * (`import_outcome`). A finding on a resource no Terraform manages has no concern (no file to fix),
 * and is reported as a finding of its own so the Cloud can offer Import for it. A check the scanner
 * reported as PASSING is reported as a finding that is nothing but its ids, so the Cloud can close
 * a finding it had open under the same uid.
 *
 * Every id is an IDENTITY, so one over the contract's cap is left out, never clipped: a clipped id
 * names another finding. Text from the scanner is neutralised where it enters (`mapExternalFindings`).
 * Pure.
 */

/** The most passing records one report carries. A scan passes far more checks than it fails, and the
 *  snapshot is one table the dashboard lists, so only this many (by uid order, stable run to run)
 *  go; a finding the cap leaves out is closed by its absence, with the weaker basis. */
export const MAX_PASS_FINDINGS = 500;

/**
 * The caps of a finding's two ids. They are `UID_CAP` and `RESOURCE_UID_CAP`
 * from the release of `@infraweaver-io/report-contract` that declares them (the Cloud accepts both
 * already); the installed version carries no such key, so the numbers are stated here until the
 * dependency is bumped, and the swap is these two lines.
 */
const UID_CAP = 512;
const RESOURCE_UID_CAP = 2048;

// control characters, line and paragraph separators, bidi controls (U+202A-202E, U+2066-2069,
// U+200E/200F, U+061C) and zero-width characters (U+200B-200D, U+FEFF): none can sit in an id
const NOT_PLAIN = new RegExp(
  `[\\x00-\\x1f\\x7f-\\x9f${[0x2028, 0x2029, 0x061c, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff].map((c) => String.fromCharCode(c)).join("")}]`,
);

/** An id the report may carry: non-empty, one line, within `max`; otherwise nothing. */
export function wireId(value: string | null | undefined, max: number): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (value === "" || value.length > max || NOT_PLAIN.test(value)) return undefined;
  return value;
}

/** The `uid`, `resource_uid` and `import_outcome` keys of a ref, each only when it has a valid value. */
export function cloudRefFields(ref: CloudRef | undefined) {
  if (!ref) return {};
  const uid = wireId(ref.uid, UID_CAP);
  const resource = wireId(ref.resource_uid, RESOURCE_UID_CAP);
  return {
    ...(uid ? { uid } : {}),
    ...(resource ? { resource_uid: resource } : {}),
    ...(ref.import_outcome ? { import_outcome: ref.import_outcome } : {}),
  };
}

const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");

/**
 * The finding keys a live-cloud finding adds, and the values of `import_outcome`. The pinned
 * `@infraweaver-io/report-contract` (0.2.0) does not list them yet; the contract release that
 * does replaces these two lists (the contract test fails the day it carries them, so they go).
 */
export const CLOUD_FINDING_KEYS = ["uid", "resource_uid", "import_outcome"] as const;
export const IMPORT_OUTCOMES = ["imported", "import_available", "not_applicable"] as const;

export type CloudOnlyFinding = {
  concern_id: string;
  concern_key: string;
  source: "reviewer";
  rule_id: string;
  severity: WireSeverity;
  category?: "security";
  assessability: "not-code-verifiable" | "pass";
  evidence?: string;
  compliance: string[];
  uid?: string;
  resource_uid?: string;
  import_outcome?: (typeof IMPORT_OUTCOMES)[number];
};

/**
 * The findings the report adds to the scan's concerns: the ones on unmanaged resources, then the
 * passing records, in a stable order.
 */
export function cloudOnlyFindings(cloud: ScanSession["cloudFindings"]): CloudOnlyFinding[] {
  if (!cloud) return [];
  const out: CloudOnlyFinding[] = [];
  const seen = new Set<string>();

  for (const u of cloud.unmanaged) {
    const uid = wireId(u.uid, UID_CAP);
    const resource = wireId(u.resource_uid, RESOURCE_UID_CAP);
    // With neither id there is nothing to tell this finding from the next one of its check.
    const basis = uid ?? resource;
    if (!basis) continue;
    const id = sha1(`unmanaged|${u.rule}|${basis}`);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      concern_id: id,
      concern_key: sha1(`reviewer|${u.rule}|${basis}`).slice(0, 12),
      source: "reviewer",
      rule_id: capWire(`reviewer:${u.rule}`, WIRE_LIMITS.rule_id),
      severity: u.severity,
      category: "security",
      // not code-verifiable, as every cloud finding is: no scan of the repo can show it fixed
      assessability: "not-code-verifiable",
      evidence: capWire(u.title, WIRE_LIMITS.evidence),
      compliance: [],
      ...(uid ? { uid } : {}),
      ...(resource ? { resource_uid: resource } : {}),
      import_outcome: u.import_outcome,
    });
  }

  const passes = [...cloud.passes].sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
  let kept = 0;
  for (const p of passes) {
    if (kept >= MAX_PASS_FINDINGS) break;
    const uid = wireId(p.uid, UID_CAP);
    // a passing record exists to close a finding by its uid: without one it is of no use
    if (!uid) continue;
    const rule = ruleToken({ rule_id: p.check, provider: p.provider });
    const id = sha1(`pass|${rule}|${uid}`);
    if (seen.has(id)) continue;
    seen.add(id);
    const resource = wireId(p.resource_uid, RESOURCE_UID_CAP);
    kept++;
    out.push({
      concern_id: id,
      concern_key: sha1(`reviewer|${rule}|${uid}`).slice(0, 12),
      source: "reviewer",
      rule_id: capWire(`reviewer:${rule}`, WIRE_LIMITS.rule_id),
      severity: "info",
      assessability: "pass",
      compliance: [],
      uid,
      ...(resource ? { resource_uid: resource } : {}),
    });
  }
  return out;
}
