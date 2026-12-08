import { $git } from "@arkwarden/ci/gitAuth";
import { errorMessage } from "@arkwarden/core/errors";
import { log } from "#app/utils/cli";
import { gitExec } from "#app/utils/gitExec";

/**
 * Blobs a partial clone (`--filter=blob:none`) is missing for the reads `checkout_pr` makes.
 *
 * A blob git needs and does not have is fetched from the promisor remote by a child `git
 * fetch` of its own, which holds none of the credentials `$git` hands out: it fails, or asks
 * for a password nobody can type. That reaches `git checkout` (the PR's changed files), the
 * range-diff behind the incremental review (both versions' changes) and, through the tree
 * the checkout leaves, `git grep` (a stale `core.sparseCheckout` is a tree that no longer
 * matches what the clone fetched). So the blobs those read are fetched here, with the run's
 * credentials, first. Which paths a sparse checkout materialises does not matter: the diff
 * of two trees names the blobs without reading any.
 */

/** Object ids per `git fetch`, so the command line stays far under the OS limit. */
const FETCH_CHUNK = 200;

export function isPartialClone(): boolean {
  try {
    return gitExec(["config", "--get", "remote.origin.promisor"], { log: false }).trim() === "true";
  } catch {
    return false;
  }
}

/** The blobs a `diff-tree --raw -z` names (the new side only unless `bothSides`); submodule commits and zero ids are not blobs. */
export function blobIdsFromRawDiff(raw: string, bothSides: boolean): string[] {
  const ids: string[] = [];
  const tokens = raw.split("\0");
  // without rename detection each entry is its metadata and then one path, so a path (the
  // PR author's, and free to look like metadata) is skipped by position, never parsed
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const match = /^:(\d+) (\d+) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) /.exec(tokens[i] ?? "");
    if (!match) continue;
    const [, oldMode, newMode, oldId = "", newId = ""] = match;
    if (bothSides && oldMode !== "160000" && !/^0+$/.test(oldId)) ids.push(oldId);
    if (newMode !== "160000" && !/^0+$/.test(newId)) ids.push(newId);
  }
  return ids;
}

/** Of `ids`, the ones this clone does not hold (`rev-list --missing=print` marks them `?`). */
function missingObjects(ids: string[]): string[] {
  const missing: string[] = [];
  for (let i = 0; i < ids.length; i += FETCH_CHUNK) {
    const out = gitExec(
      ["rev-list", "--objects", "--no-walk", "--missing=print", ...ids.slice(i, i + FETCH_CHUNK)],
      { log: false },
    );
    for (const line of out.split("\n"))
      if (line.startsWith("?")) missing.push(line.slice(1).trim());
  }
  return missing;
}

/** The blobs that differ between two commits: the `to` side always, the `from` side when a diff must be computed. */
export type BlobRange = { from: string; to: string; bothSides: boolean };

/**
 * A PR version's change against the base branch (merge base to tip), both sides: what the
 * incremental diff's range-diff reads. `undefined` when no merge base can be found.
 */
export function changeRange(baseRef: string, sha: string): BlobRange | undefined {
  try {
    const from = gitExec(["merge-base", `origin/${baseRef}`, sha], { log: false }).trim();
    return from ? { from, to: sha, bothSides: true } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fetch, with credentials, the blobs of `ranges` that a partial clone lacks. Best effort: on
 * any failure the reads that follow degrade as they did before (the checkout needs the
 * persisted credentials the runner may not keep, no incremental diff, a note on the impact
 * leads). Call only on a partial clone (see {@link isPartialClone}).
 */
export async function prefetchBlobs(params: {
  ranges: Array<BlobRange | undefined>;
  gitToken: string;
}): Promise<void> {
  try {
    const wanted = new Set<string>();
    for (const range of params.ranges) {
      if (!range) continue;
      try {
        const raw = gitExec(
          ["diff-tree", "-r", "--raw", "--no-renames", "--no-abbrev", "-z", range.from, range.to],
          { log: false },
        );
        for (const id of blobIdsFromRawDiff(raw, range.bothSides)) wanted.add(id);
      } catch (err) {
        log.debug(`» no blobs to prefetch for ${range.to.slice(0, 7)}: ${errorMessage(err)}`);
      }
    }
    const missing = missingObjects([...wanted]);
    if (missing.length === 0) return;
    log.debug(`» partial clone: prefetching ${missing.length} blob(s) the next git reads need`);
    for (let i = 0; i < missing.length; i += FETCH_CHUNK) {
      // the fetch git itself runs for a missing object, with the credentials it lacks
      await $git(
        "fetch",
        [
          "--no-tags",
          "--no-write-fetch-head",
          "--filter=blob:none",
          // git's own lazy fetch negotiates nothing, and so must this: in a shallow clone a
          // fetch that reports its commits to the server is answered "bad revision" for a
          // blob it asks for. A glob that matches no ref leaves nothing to report.
          "--negotiation-tip=refs/nothing/*",
          "origin",
          ...missing.slice(i, i + FETCH_CHUNK),
        ],
        { token: params.gitToken },
      );
    }
  } catch (err) {
    log.debug(`» prefetch of blobs failed: ${errorMessage(err)}`);
  }
}
