/**
 * Which findings a fix resolved where its rule still fires elsewhere in the file.
 *
 * terraform_verify_remediation keys a finding on (scanner, rule, file), so a
 * rule fixed on one resource but still firing on another in the same file read
 * as unfixed for both: AWSGoat's open-egress fix on two of four security groups
 * verified as 0 of 5. Counting by resource instead risks the opposite error —
 * a fix that moves the defect onto a new resource would look resolved — so a
 * finding counts as resolved at its own site only when ALL of these hold:
 *
 *   - it was placed on a resource when it was reported, by a scan of the tree
 *     as it then stood, and no later scan placed the same id elsewhere;
 *   - that resource is still declared in the file (a renamed or deleted one
 *     proves nothing);
 *   - the rule no longer fires on it;
 *   - every place the rule still fires in the file is a resource it already
 *     fired on before the fix (no new site, and no finding outside a resource).
 *
 * Anything else keeps the file-level answer, which under-claims and never
 * over-claims.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readRegularFileBounded } from "#app/mcp/boundedRead";
import type { ScanSession } from "#app/mcp/terraform/scanSession";
import { resourceAddressAt } from "#app/mcp/terraform/suppressions";
import { type Concern, concernKeyOf } from "#app/mcp/terraform/types";

/** A reader that returns each file under `cwd` once, or null when unreadable. */
export function fileReader(cwd: string): (file: string) => string | null {
  const cache = new Map<string, string | null>();
  return (file) => {
    if (!cache.has(file)) {
      let text: string | null;
      try {
        text = readFileSync(join(cwd, file), "utf8");
      } catch {
        text = null;
      }
      cache.set(file, text);
    }
    return cache.get(file) ?? null;
  };
}

/** The most a scanner skip file (`.trivyignore*`, `.checkov.y*ml`) is read for: well past any real one. */
const MAX_SKIP_FILE_BYTES = 1024 * 1024;

/** What a skip file is: its text, nothing there, or there and not safe to read. */
export type SkipFileRead =
  | { kind: "text"; text: string }
  | { kind: "absent" }
  | { kind: "unreadable" };

/**
 * A reader for the skip files in the checkout, which a pull request author controls. Only a
 * missing file is `absent` (no skip); a directory, device, FIFO, symlink, oversize file or one
 * that cannot be opened is `unreadable`, so a silenced rule is never counted as cleared because
 * its ignore file was made unreadable. Nothing is read past the cap, and no link is followed.
 */
export function skipFileReader(cwd: string): (file: string) => SkipFileRead {
  return (file) => {
    const r = readRegularFileBounded(join(cwd, file), MAX_SKIP_FILE_BYTES, {
      followSymlinks: false,
    });
    if (r.kind === "text") return r;
    return r.kind === "absent" ? { kind: "absent" } : { kind: "unreadable" };
  };
}

/** The resource a concern sits in, read from the file as it is now. */
export function siteOf(c: Concern, read: (file: string) => string | null): string | null {
  const text = read(c.location.file);
  return text === null ? null : resourceAddressAt(text, c.location.line);
}

/**
 * Remember where each reported concern sat, and the first sites per key.
 *
 * `linesMatchTree` says the concerns were scanned off the tree in `cwd` as it
 * is now. Without it (a findings file or external report, which may describe
 * another commit) their lines are not trusted to name today's resources: their
 * ids get no site and their keys no first sites.
 */
export function recordConcernSites(
  session: ScanSession,
  concerns: Concern[],
  cwd: string,
  linesMatchTree: boolean,
): void {
  const read = fileReader(cwd);
  session.siteById ??= new Map();
  session.firstSitesByKey ??= new Map();
  const first = session.firstSitesByKey;
  const fresh = new Map<string, Set<string | null>>();
  for (const c of concerns) {
    const site = linesMatchTree ? siteOf(c, read) : null;
    // an id is line-pinned, so after an edit a re-scan can report a different
    // finding under it. It keeps the site it was first reported at; placed
    // anywhere else later, it is ambiguous and gets none.
    const prior = session.siteById.get(c.id);
    session.siteById.set(c.id, prior === undefined || prior === site ? site : null);
    if (!linesMatchTree) continue;
    const key = concernKeyOf(c);
    if (first.has(key)) continue;
    const sites = fresh.get(key) ?? new Set();
    sites.add(site);
    fresh.set(key, sites);
  }
  for (const [key, sites] of fresh) first.set(key, sites);
}

export interface SiteRequest {
  id: string;
  /** the (scanner, rule, file) key */
  key: string;
  /** the resource address the finding sat in when reported, or null */
  site: string | null;
  file: string | undefined;
}

export function resolvedAtSite(params: {
  requested: readonly SiteRequest[];
  /** every finding the re-scan reports, with the resource it sits in */
  current: readonly { key: string; site: string | null }[];
  /** per key, the resources the rule fired on in the first scan of the run */
  firstSites: ReadonlyMap<string, ReadonlySet<string | null>>;
  /** the resource addresses a file declares now */
  declared: (file: string) => ReadonlySet<string>;
}): string[] {
  const firingByKey = new Map<string, (string | null)[]>();
  for (const c of params.current) {
    const list = firingByKey.get(c.key) ?? [];
    list.push(c.site);
    firingByKey.set(c.key, list);
  }
  const out: string[] = [];
  for (const r of params.requested) {
    if (r.site === null || r.file === undefined) continue;
    const firing = firingByKey.get(r.key) ?? [];
    const known = params.firstSites.get(r.key);
    if (known === undefined) continue;
    if (firing.some((s) => s === null || !known.has(s))) continue;
    if (firing.includes(r.site)) continue;
    if (!params.declared(r.file).has(r.site)) continue;
    out.push(r.id);
  }
  return out;
}
