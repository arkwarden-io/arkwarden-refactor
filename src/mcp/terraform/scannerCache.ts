/**
 * Per-process cache for the READ-ONLY scan paths (the deferred 3.5 "tool-result
 * caching", scoped safely).
 *
 * The cache key is a CONTENT hash of the Terraform tree plus the active toolchain,
 * which makes it self-invalidating: any file edit — a remediation fix above all —
 * changes the hash, so a stale result can never be returned for a changed tree.
 *
 * WHAT IS WIRED IN, AND WHY THAT SET. `terraform_scan`, and `runAssessmentPipeline`
 * — which means terraform_assess, terraform_emit_sarif, terraform_emit_evidence,
 * terraform_emit_oscal and terraform_emit_vex, plus the assess CLI. The Assess mode
 * prompt drives assess → emit_sarif → optionally the evidence bundle in one run, so
 * before this the full scanner suite (fmt, validate+init, tflint, trivy, checkov,
 * native) executed 3–5 times over a tree that had not changed between them.
 *
 * WHAT IS DELIBERATELY NOT. The ✗→✓ verifier (`terraform_verify_remediation`)
 * ALWAYS re-scans fresh by calling `runScanners` directly, never through here — so
 * a cache can never make the verifier read a fixed tree as still-broken or
 * vice-versa. That is the one caller whose whole purpose is to observe a CHANGE,
 * and it is the reason this file exists as a separate seam rather than caching
 * inside `runScanners` itself. Adding a caller here means asserting it only ever
 * reports on a tree it did not modify.
 *
 * The returned array is SHARED with every later hit, so callers must treat it as
 * immutable. Today's post-processing does: `dedupe`, `attachSourceSnippets` and
 * `applySuppressions` all build new arrays and spread new Concern objects rather
 * than writing through to the originals.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { MAX_TF_FILE_BYTES } from "#app/mcp/modules";
import { planDigest } from "#app/mcp/terraform/plan";
import { type RunScannersOptions, runScanners } from "#app/mcp/terraform/scanners";
import { findCommittedStateFiles } from "#app/mcp/terraform/stateFiles";
import type { ScannerOutcome } from "#app/mcp/terraform/types";
import { TreeSnapshot } from "#app/mcp/treeSnapshot";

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
//
// The values are PROMISES, so two callers that ask for the same key at once (the
// assess pipeline and a scan, or two parallel tool calls) share one run instead
// of both running the whole suite.
const cache = new Map<string, Promise<ScannerOutcome[]>>();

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

/** Every file the scanners read that can change their result: configuration in
 *  both syntaxes and both dialects, and variable values. A `.tf`-only key served
 *  a PR that changed nothing but `terraform.tfvars` the scan of the tree before
 *  it. Not the lock file: the scan's own `terraform init` writes one, and keying
 *  on it would make every scan miss the entry the one before it stored. */
const KEYED_SUFFIXES = [".tf", ".tf.json", ".tofu", ".tfvars", ".tfvars.json"] as const;

/** Scanner configuration at the root of the tree. These change what tflint,
 *  Trivy and Checkov report (rules enabled, findings ignored, a baseline) with
 *  no `.tf` change, so an edit to one must not be served the scan from before. */
const KEYED_CONFIG_FILES = [
  ".tflint.hcl",
  ".trivyignore",
  ".trivyignore.yaml",
  "trivy.yaml",
  ".checkov.yaml",
  ".checkov.yml",
  ".checkov.baseline",
] as const;

const YAML_OR_JSON = [".yaml", ".yml", ".json"] as const;

/** The files each non-Terraform Checkov framework reads. Without these a multi-language
 *  scan served the scan from before an edit to a manifest, a template or a Dockerfile,
 *  because the key held Terraform files only. Frameworks that are not listed (the
 *  Terraform pair, `pulumi`) add nothing. */
const FRAMEWORK_SUFFIXES: Readonly<Record<string, readonly string[]>> = {
  cloudformation: YAML_OR_JSON,
  serverless: YAML_OR_JSON,
  kubernetes: YAML_OR_JSON,
  kustomize: YAML_OR_JSON,
  ansible: YAML_OR_JSON,
  helm: [...YAML_OR_JSON, ".tpl"],
  arm: [".json"],
  bicep: [".bicep"],
  dockerfile: ["Dockerfile", ".dockerfile"],
};

/** The suffixes the enabled Checkov frameworks add to the Terraform ones. Pure. */
function frameworkSuffixes(frameworks: readonly string[] | undefined): string[] {
  return [...new Set((frameworks ?? []).flatMap((fw) => FRAMEWORK_SUFFIXES[fw] ?? []))];
}

/** Content hash of every scanner-read file under `cwd` (sorted for determinism),
 *  mixed with an `extra` signature (the toolchain). Reading the files is cheap
 *  next to running Trivy/Checkov, and hashing CONTENT (not mtime) means an edit
 *  that rewrites a file in place still busts the key. `extraSuffixes` widens the
 *  walk to the files of the enabled non-Terraform frameworks. One walk covers every
 *  suffix, with the per-suffix file cap scaled to match. */
export function treeHash(
  cwd: string,
  extra: string,
  extraSuffixes: readonly string[] = [],
  snap: TreeSnapshot = new TreeSnapshot(),
): string {
  const h = createHash("sha256");
  const suffixes = [...new Set([...KEYED_SUFFIXES, ...extraSuffixes])];
  const walk = snap.walk(cwd, suffixes, 8, 2000 * suffixes.length);
  // a symlink at a Terraform file's place is read by the scanners but not by this walk, so a
  // retargeted link would leave the key unchanged: a tree holding one is never served a cached scan
  if (walk.symlinks && walk.symlinks.length > 0) h.update(`symlinked\0${randomUUID()}\0`);
  const files = new Set([
    ...walk.files,
    ...KEYED_CONFIG_FILES.filter((name) => existsSync(join(cwd, name))),
  ]);
  for (const rel of [...files].sort()) {
    h.update(rel);
    h.update("\0");
    // A file the snapshot holds (the common case) is hashed from it, so the
    // layout, roots and native pack that read it next do not read it again. One
    // too large to hold, or unreadable, is streamed from disk as before: the
    // digest is the file's bytes either way.
    const held = snap.bytes(join(cwd, rel), MAX_TF_FILE_BYTES);
    if (held) {
      h.update(held);
      h.update("\0");
      continue;
    }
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
 *  module-fetch credential is present (it can change private-module resolution).
 *
 *  The installed scanner VERSIONS are not in it, on purpose: the cache lives for one
 *  process and the integrity probe reads each version once per process, so a version
 *  cannot change under an entry. Keying on the probe would also make the first scan
 *  (no probe yet) miss the entry the second one stores. */
function toolchainSignature(opts: RunScannersOptions): string {
  return JSON.stringify({
    selection: opts.selection ?? null,
    fetch: opts.terraformEnv ? Object.keys(opts.terraformEnv).sort() : null,
    // external-module resolution changes WHICH code checkov scans, so a scan
    // with it on must never be served a cached scan that had it off (else the
    // b.4 internal findings would silently vanish — the laundering this guards).
    externalModules: opts.downloadExternalModules ?? false,
    // checkov's framework list changes WHICH files checkov even looks at — a
    // multi-language scan served a Terraform-only cache entry would silently
    // drop every non-Terraform finding (same laundering class as above).
    checkovFrameworks: opts.checkovFrameworks ? [...opts.checkovFrameworks].sort() : null,
    // the native repeated-literal rule keys its findings on this threshold, so
    // two scans differing only here produce different finding sets.
    repeatedLiteralThreshold: opts.repeatedLiteralThreshold ?? null,
    // and the opt-in identifier-style rule produces findings only when it is on
    identifierStyle: opts.identifierStyle ?? "off",
    // and the cloud-name rules on the `naming:` block
    naming: opts.naming ?? null,
    // and, for a name a variable builds, on the plan that supplies it: a scan of
    // one plan must never be served for another, or for none
    plan: opts.plan ? planDigest(opts.plan) : null,
    // a scoped scan holds only some directories' findings, and the variable
    // files decide which values trivy and checkov evaluate
    scope: opts.scope ?? null,
    varFiles: opts.varFiles ?? null,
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
export async function runScannersCached(
  cwd: string,
  opts: RunScannersOptions = {},
): Promise<ScannerOutcome[]> {
  // The committed-state-file rule reads the git index, not the `.tf` tree, so
  // the tracked state files join the key: staging or untracking one must not be
  // served the scan from before (a stale "clean" would reach signed evidence).
  const stateFiles = JSON.stringify(findCommittedStateFiles(cwd));
  // one read of the tree for the key and, on a miss, for the scan it keys
  const snap = new TreeSnapshot();
  const key = treeHash(
    cwd,
    `${toolchainSignature(opts)}\0${stateFiles}`,
    frameworkSuffixes(opts.checkovFrameworks),
    snap,
  );
  const hit = cache.get(key);
  if (hit) {
    // re-insert so a key still in use is not the one evicted next.
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const pending = runScanners(cwd, opts, snap);
  cache.set(key, pending);
  if (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  let out: ScannerOutcome[];
  try {
    out = await pending;
  } catch (error) {
    if (cache.get(key) === pending) cache.delete(key);
    throw error;
  }
  // A scanner that FAILED to run (a Trivy timeout, an unreadable report, a
  // failed init) says nothing about the tree, so its outcome is not kept: the
  // next call tries again instead of replaying the failure for as long as the
  // tree stays unchanged. A scanner that is simply absent or switched off is
  // stable, and is kept like any other result.
  if (out.some(failedToRun) && cache.get(key) === pending) cache.delete(key);
  return out;
}

const FAILED_RUN =
  /exited \d+|without a report|could not parse|timed out|timeout|did not run|failed|killed|discarded/i;

/** whether an outcome is a scanner that tried and did not get a result. */
function failedToRun(outcome: ScannerOutcome): boolean {
  return !outcome.ran && FAILED_RUN.test(outcome.skipped_reason ?? "");
}

/** Drop the cache (test isolation / explicit invalidation). */
export function clearScannerCache(): void {
  cache.clear();
}
