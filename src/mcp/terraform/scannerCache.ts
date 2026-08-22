/**
 * Per-process cache for the read-only `terraform_scan` tool (the deferred 3.5
 * "tool-result caching", scoped safely).
 *
 * The cache key is a CONTENT hash of the Terraform tree plus the active toolchain,
 * which makes it self-invalidating: any file edit — a remediation fix above all —
 * changes the hash, so a stale result can never be returned for a changed tree.
 *
 * It is DELIBERATELY wired only into `terraform_scan`. The ✗→✓ verifier
 * (`terraform_verify_remediation`) ALWAYS re-scans fresh by calling `runScanners`
 * directly, never through here — so a cache can never make the verifier read a
 * fixed tree as still-broken or vice-versa. Within one run the only thing that
 * varies between repeated `terraform_scan` calls on an UNCHANGED tree is nothing,
 * so those repeats become instant; the first scan after any edit always re-runs.
 */
import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { walkTfFiles } from "#app/mcp/modules";
import { type RunScannersOptions, runScanners } from "#app/mcp/terraform/scanners";
import type { ScannerOutcome } from "#app/mcp/terraform/types";

/**
 * How many tree states are retained.
 *
 * The key is a content hash, so a remediation run — which edits the tree, then
 * re-scans, over and over — produces a NEW key every time and never revisits an
 * old one. An unbounded map would therefore accumulate one full `ScannerOutcome[]`
 * per edit for the lifetime of the process, all of it unreachable: retained
 * garbage that grows with the length of the run and the size of the estate.
 *
 * A small bound keeps the property the cache exists for (repeated scans of an
 * UNCHANGED tree are instant, and a scan under a different toolchain signature
 * does not evict the one under the current signature) while making the ceiling
 * a constant instead of a function of how long the agent works.
 */
const MAX_ENTRIES = 8;

// insertion-ordered; the oldest key is the first one `keys()` yields, which is
// what makes the eviction below least-recently-USED rather than merely oldest —
// a hit re-inserts, moving that key to the end.
const cache = new Map<string, ScannerOutcome[]>();

/**
 * The scratch buffer every file is hashed through.
 *
 * One buffer for the whole walk, reused file after file. Hashing is a STREAMING
 * operation — `update` consumes each chunk and keeps only its own state — so
 * materialising a whole file to feed it was never necessary, and on the tree
 * this walks it is the difference between a constant 64 KiB and a fresh Buffer
 * per file sized to whatever that file happens to be. That mattered here more
 * than most places: this hash is the KEY, so it runs on every `terraform_scan`
 * including the ones that go on to hit the cache and do no other work at all.
 */
const HASH_CHUNK = Buffer.allocUnsafe(64 * 1024);

/** Content hash of every Terraform file under `cwd` (sorted for determinism),
 *  mixed with an `extra` signature (the toolchain). Reading the files is cheap
 *  next to running Trivy/Checkov, and hashing CONTENT (not mtime) means an edit
 *  that rewrites a file in place still busts the key. */
export function treeHash(cwd: string, extra: string): string {
  const h = createHash("sha256");
  for (const rel of walkTfFiles(cwd).sort()) {
    h.update(rel);
    h.update("\0");
    let fd: number | undefined;
    try {
      fd = openSync(join(cwd, rel), "r");
      // The bytes fed to `update` are exactly the file's bytes in order, so the
      // digest is identical to hashing it whole — chunking changes the memory
      // profile, never the key.
      let n: number;
      // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic read-until-EOF
      while ((n = readSync(fd, HASH_CHUNK, 0, HASH_CHUNK.length, null)) > 0) {
        h.update(n === HASH_CHUNK.length ? HASH_CHUNK : HASH_CHUNK.subarray(0, n));
      }
    } catch {
      h.update("<unreadable>");
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* already gone */
        }
      }
    }
    h.update("\0");
  }
  h.update(extra);
  return h.digest("hex");
}

/** Stable signature of the run's toolchain — the selected tools (the `enabled`
 *  method is dropped by JSON, leaving the gated/disabled config) plus whether a
 *  module-fetch credential is present (it can change private-module resolution). */
function toolchainSignature(opts: RunScannersOptions): string {
  return JSON.stringify({
    selection: opts.selection ?? null,
    fetch: opts.terraformEnv ? Object.keys(opts.terraformEnv).sort() : null,
    // external-module resolution changes WHICH code checkov scans, so a scan
    // with it on must never be served a cached scan that had it off (else the
    // b.4 internal findings would silently vanish — the laundering this guards).
    externalModules: opts.downloadExternalModules ?? false,
    // egress policy changes both the subprocess env AND the outcome's
    // `egress_isolation` marker — a denied scan must not serve an open-scan
    // cache entry (or vice versa), else the run summary lies about isolation.
    network: opts.toolsNetwork
      ? {
          base: opts.toolsNetwork.base,
          perTool: [...opts.toolsNetwork.perTool.entries()].sort(),
          allow: [...opts.toolsNetwork.extraAllowedHosts].sort(),
        }
      : null,
  });
}

/**
 * `runScanners` with a per-process, tree-content-keyed cache — ONLY for the
 * read-only scan path. Identical signature to `runScanners`. Never call this from
 * the verifier; call `runScanners` there so it always re-scans fresh.
 */
export function runScannersCached(cwd: string, opts: RunScannersOptions = {}): ScannerOutcome[] {
  const key = treeHash(cwd, toolchainSignature(opts));
  const hit = cache.get(key);
  if (hit) {
    // re-insert so a key still in use is not the one evicted next.
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const out = runScanners(cwd, opts);
  cache.set(key, out);
  if (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  return out;
}

/** Drop the cache (test isolation / explicit invalidation). */
export function clearScannerCache(): void {
  cache.clear();
}
