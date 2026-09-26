/**
 * Finding lineage: an identity per rule, file and enclosing resource that
 * survives line shifts, and the check that names a finding the team already
 * resolved when it returns.
 *
 * Two identities already exist and neither is this one. The content `id` keys on
 * the line, so any edit above a finding re-mints it. `concernKeyOf` drops the
 * line but keys on the FILE, so two buckets in one file that both lack
 * encryption collapse into one — right for the baseline gate, which asks "does
 * this rule still fire in this file", and wrong for anything that must tell the
 * two buckets apart (a code-scanning alert, a returning finding).
 *
 * The lineage key adds the enclosing resource address (`aws_s3_bucket.logs`),
 * read from the source the same way resource-scoped waivers are matched. It is
 * stable across line shifts and distinct per resource. A line outside any
 * resource block (a provider block, a stray comment) has no address, and its key
 * degrades to the per-file identity rather than guessing one.
 *
 * It is not quite per INSTANCE: two hits of one rule inside one resource (two
 * `ingress` blocks) share a key. Nothing in the source names them apart stably —
 * a nested-block path shifts when a sibling block is added, a line on any edit —
 * so the SARIF builder, where they must not collapse into one alert, tells them
 * apart with an occurrence ordinal instead.
 *
 * The reintroduction check follows the rule the dedupe ladder in Google's Mantis
 * toolkit uses for resolved findings (Apache-2.0): a finding that matches one
 * previously resolved is KEPT and flagged, never folded into the old record,
 * because "this came back" is the most useful thing a reader can be told about
 * it. It is informational: the finding still gates exactly as any new finding.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resourceAddressAt } from "#app/mcp/terraform/suppressions";
import { bareRuleOf, type Concern, concernKeyOf } from "#app/mcp/terraform/types";

/** reads a repo-relative file; null when absent or unreadable. */
export type ReadRepoFile = (relPath: string) => string | null;

/** A reader over `cwd` that never throws. */
export function repoFileReader(cwd: string): ReadRepoFile {
  return (rel) => {
    try {
      return readFileSync(join(cwd, rel), "utf-8");
    } catch {
      return null;
    }
  };
}

type LineageInput = Pick<Concern, "source" | "rule_id" | "location">;

/** The lineage key for a concern whose enclosing resource is `address`. */
export function lineageKeyOf(c: LineageInput, address: string | null): string {
  return createHash("sha1")
    .update(`${c.source}|${bareRuleOf(c.source, c.rule_id)}|${c.location.file}|${address ?? ""}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * A lineage-key function that reads each file at most once. Without a reader
 * every key degrades to the per-file identity — still line-independent, just
 * coarser — so a caller with no filesystem gets a stable answer, not an error.
 */
export function lineageResolver(read?: ReadRepoFile): (c: LineageInput) => string {
  const files = new Map<string, string | null>();
  return (c) => {
    if (!read) return lineageKeyOf(c, null);
    let content = files.get(c.location.file);
    if (content === undefined) {
      content = read(c.location.file);
      files.set(c.location.file, content);
    }
    const address = content === null ? null : resourceAddressAt(content, c.location.line);
    return lineageKeyOf(c, address);
  };
}

/** A finding the resolved ledger says the team already fixed. */
export interface ReintroducedFinding {
  concern_id: string;
  rule_id: string;
  location: Concern["location"];
  /** when the ledger first recorded it resolved */
  resolved_at: string;
}

/**
 * The concerns whose line-independent key the ledger records as resolved.
 *
 * Keyed on `concernKeyOf`, the same identity the baseline the ledger lives in
 * gates on — so "resolved" and "accepted" can never disagree about what counts
 * as the same finding.
 */
export function findReintroduced(
  concerns: Concern[],
  resolved: ReadonlyMap<string, string>,
): ReintroducedFinding[] {
  if (resolved.size === 0) return [];
  const out: ReintroducedFinding[] = [];
  for (const c of concerns) {
    const resolvedAt = resolved.get(concernKeyOf(c));
    if (resolvedAt === undefined) continue;
    out.push({
      concern_id: c.id,
      rule_id: c.rule_id,
      location: c.location,
      resolved_at: resolvedAt,
    });
  }
  return out;
}
