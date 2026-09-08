// Runs from the `post:` hook (entryPost.ts), so imports here MUST stay
// stdlib-only — `entryPost.stdlibOnly.test.ts` walks the transitive graph.

import { rmSync } from "node:fs";
import { PRODUCT_SLUG } from "#app/brand";
import * as core from "#app/utils/github/ghaCore";

/** `$GITHUB_STATE` key `createTempDirectory()` writes and `cleanupTempDir()` reads. */
export const TEMP_DIR_STATE_KEY = "infraweaver_temp_dir";

/**
 * Delete the shared temp directory created by `createTempDirectory()`.
 *
 * `mkdtempSync(join(tmpdir(), "infraweaver-"))` had no counterpart anywhere in
 * the action, so every run left its checkout and tool installs behind. On
 * GitHub-hosted runners that is invisible — the VM is destroyed with the job —
 * but a self-hosted runner accumulates one per run forever. It is worst when
 * `/tmp` is a tmpfs: the leak is then RAM, not disk. One upstream host reached
 * 58 leaked clones (12 GB, `/tmp` 100% full) in a single day, which starved the
 * box badly enough that the kernel OOM-killed unrelated jobs.
 *
 * Runs from `post:` rather than a `finally` in the main step so it also fires
 * on cancellation, timeout, and unhandled errors — the paths that leak most.
 * Best-effort by design: a failure here must never fail the job.
 */
export function cleanupTempDir(): void {
  const dir = core.getState(TEMP_DIR_STATE_KEY);
  // Only ever remove a directory we recognise as ours. The leaf is split by
  // hand rather than with `basename` to keep the import surface at `node:fs`.
  const leaf = dir.split(/[\\/]/).pop() ?? "";
  if (!dir || !leaf.startsWith(`${PRODUCT_SLUG}-`)) return;
  try {
    rmSync(dir, { recursive: true, force: true });
    core.info(`${PRODUCT_SLUG} post-hook: removed temp dir ${dir}`);
  } catch (err) {
    core.warning(`${PRODUCT_SLUG} post-hook: temp dir cleanup failed — ${err}`);
  }
}
