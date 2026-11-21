/**
 * Cross-run caching for the agent-CLI tarballs, on the GitHub Actions cache.
 *
 * WHAT IT SAVES. Every run downloads the agent CLI afresh — a multi-megabyte
 * tarball, on every run, of every repo, forever, billed as runner minutes. Nothing
 * about it changes between runs of a pinned version, so it is the clearest waste
 * in the startup path.
 *
 * WHY THE TARBALL AND NOT THE EXTRACTED TREE. Caching the unpacked CLI would be
 * marginally faster and would quietly dismantle this engine's supply-chain
 * posture. Every install today verifies the downloaded tarball against the digest
 * the registry published for that exact version (see `verifyTarballIntegrity`),
 * and that check is the reason the installer refuses `curl | sh` elsewhere. A
 * restored TREE has no digest to check and would be trusted on the strength of a
 * cache entry — and an Actions cache is writable by any workflow on the branch,
 * which is a materially weaker trust boundary than the npm registry.
 *
 * Caching the tarball keeps the check intact: a restored tarball is verified
 * against the registry-published digest on exactly the same code path as a freshly
 * downloaded one, so a poisoned or corrupted cache entry fails the install rather
 * than executing. The digest itself is always re-fetched from the registry (a small
 * JSON request), never cached — caching it would let a poisoned entry vouch for
 * itself. What the cache removes is the multi-megabyte transfer, not the proof.
 *
 * WHAT IS CACHED. The wrapper tarball is small; the bytes are in the platform
 * packages (`opencode-linux-x64`, `@anthropic-ai/claude-code-linux-x64`, 150 to
 * 250 MB each) that `npm install` used to download on every run. `install.ts`
 * fetches those itself and caches them here the same way, so the rule above holds
 * for every byte of the CLI: the tarball is stored, the digest is re-checked on
 * every use, and the tree is extracted fresh.
 *
 * ENTIRELY BEST-EFFORT. Every failure here — cache service down, a miss, a save
 * that loses a race with a concurrent job — falls back to the ordinary download
 * path. A caching layer must never be able to fail a run.
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import { log } from "#app/utils/cli";
import { runnerEnv } from "#app/utils/processEnv";

/**
 * Cache key for one package version.
 *
 * The resolved EXACT version is in the key, so a range that resolves somewhere new
 * misses rather than serving the old artifact. The platform is not: an npm tarball
 * is the same bytes everywhere, and keying on it would multiply the entries stored
 * for no benefit.
 */
export function tarballCacheKey(packageName: string, version: string): string {
  // `/` and `@` are legal in a package name and awkward in a cache key; the
  // substitution is injective enough for a namespace this small.
  const safe = packageName.replace(/[@/]/g, "-").replace(/^-/, "");
  return `infraweaver-npm-tarball-${safe}-${version}`;
}

/** Lazily loaded so a non-Actions context (local CLI, tests) never pays for it. */
async function actionsCache(): Promise<typeof import("@actions/cache") | null> {
  try {
    const mod = await import("@actions/cache");
    // False off GitHub Actions and when the cache service is disabled for the
    // repo — in both cases there is nothing to talk to.
    return mod.isFeatureAvailable() ? mod : null;
  } catch {
    return null;
  }
}

/**
 * Try to restore a cached tarball to `tarballPath`.
 *
 * Returns true only when the file is present afterwards. The caller MUST still
 * verify it against the registry digest — see the module note.
 */
export async function restoreTarball(params: {
  tarballPath: string;
  packageName: string;
  version: string;
}): Promise<boolean> {
  const cache = await actionsCache();
  if (!cache) return false;
  const key = tarballCacheKey(params.packageName, params.version);
  try {
    const hit = await cache.restoreCache([params.tarballPath], key);
    if (!hit) return false;
    log.debug(`» restored ${params.packageName}@${params.version} tarball from cache`);
    return true;
  } catch (error) {
    log.debug(`» tarball cache restore failed (ignored): ${String(error)}`);
    return false;
  }
}

/** Save a VERIFIED tarball for future runs. Never throws. */
export async function saveTarball(params: {
  tarballPath: string;
  packageName: string;
  version: string;
}): Promise<void> {
  const cache = await actionsCache();
  if (!cache) return;
  const key = tarballCacheKey(params.packageName, params.version);
  try {
    await cache.saveCache([params.tarballPath], key);
    log.debug(`» cached ${params.packageName}@${params.version} tarball`);
  } catch (error) {
    // A concurrent job saving the same key first throws `ReserveCacheError`, which
    // is a success for our purposes: the entry exists. Everything else is equally
    // non-fatal — the next run simply downloads again.
    log.debug(`» tarball cache save skipped (ignored): ${String(error)}`);
  }
}

/**
 * Where a package's tarball lives on the runner, for the cache AND the install.
 *
 * It must be the SAME path on every run: `@actions/cache` folds the path list into
 * the cache version, so a tarball saved from this run's random temp directory could
 * never be restored by the next run, whose temp directory has a different name.
 * `RUNNER_TEMP` is the runner's own stable scratch space (and is emptied between
 * jobs on a hosted runner); the OS temp directory stands in off Actions.
 */
export function tarballCachePath(packageName: string, version: string): string {
  const safe = packageName.replace(/[@/]/g, "-").replace(/^-/, "");
  return join(
    runnerEnv.RUNNER_TEMP || tmpdir(),
    "infraweaver-npm-tarballs",
    `${safe}-${version}.tgz`,
  );
}
