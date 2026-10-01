import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join, posix } from "node:path";
import type { LocalToolContext } from "#app/mcp/localContext";
import { walkTfFiles } from "#app/mcp/modules";
import { loadBaselineForRun, loadResolvedLedger } from "#app/mcp/terraform/baseline";
import { annotateConcerns } from "#app/mcp/terraform/concernResult";
import { lineageResolver, repoFileReader } from "#app/mcp/terraform/lineage";
import {
  computeScanDelta,
  declaredAddresses,
  type GateDelta,
  localModuleSources,
  type MovedBlock,
  parseMovedBlocks,
} from "#app/mcp/terraform/scanDelta";
import { runScannersCached } from "#app/mcp/terraform/scannerCache";
import { changedTerraformFiles, resetTerraformInitCache } from "#app/mcp/terraform/scanners";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { run } from "#app/mcp/terraform/subprocess";
import { inChangedFiles, type ScanScanners } from "#app/mcp/terraform/tools/scan";
import {
  type Concern,
  isReviewedTerraformFile,
  SEVERITY_RANK,
  type Severity,
} from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";
import type { PullRequestRunContext } from "#app/utils/github/pullRequestEvent";
import { resolveToolSelection } from "#app/utils/prompt/toolSelection";
import { resolveModuleCredentialEnv } from "#app/utils/setup/registryAuth";

const realScanners: ScanScanners = { runScannersCached, changedTerraformFiles };

/**
 * The findings gate's scan. Run by the engine, not the agent, before the agent
 * starts — so the `findings-gate` verdict for a given tree and configuration is
 * the same on every run:
 *
 *   - the TREE is the checkout the run was invoked on. A Remediate run branches
 *     and edits in this same working copy, so an end-of-run scan would gate the
 *     fix branch rather than the PR.
 *   - the THRESHOLD and SCOPE are the configured ones. `terraform_scan` lets the
 *     agent override both per call, which is right for choosing what to fix and
 *     wrong for deciding whether a PR passes.
 *
 * The scanner options mirror `runScan`'s field for field, so the agent's first
 * default `terraform_scan` of the unchanged tree is served from this scan's
 * cache entry instead of running the toolchain twice.
 *
 * Returns undefined when the checkout has no Terraform: the outputs then stay
 * unset, which is how a workflow tells "not scanned" from "scanned clean".
 */
export async function runGateScan(
  ctx: LocalToolContext,
  scanners: ScanScanners = realScanners,
  isTerraform?: (c: Concern) => boolean,
): Promise<Concern[] | undefined> {
  const cwd = ctx.payload.cwd ?? process.cwd();
  if (walkTfFiles(cwd).length === 0) return undefined;
  return scanTree(ctx, cwd, diffScope(ctx, cwd, scanners), scanners, isTerraform);
}

/** What a pull-request review judges: its own file scope, JSON syntax included. */
const reviewedConcern = (c: Concern): boolean => isReviewedTerraformFile(c.location.file);

/** the changed-file set a `scan_scope: diff` run keeps; null = everything. */
function diffScope(ctx: LocalToolContext, cwd: string, scanners: ScanScanners): Set<string> | null {
  return (ctx.payload.scanScope ?? "full") === "diff" ? scanners.changedTerraformFiles(cwd) : null;
}

/** One gate-configured scan of the tree at `cwd`, kept to `changed` when set. */
async function scanTree(
  ctx: LocalToolContext,
  cwd: string,
  changed: Set<string> | null,
  scanners: ScanScanners,
  isTerraform?: (c: Concern) => boolean,
): Promise<Concern[]> {
  const outcomes = await scanners.runScannersCached(cwd, {
    selection: resolveToolSelection(ctx.payload),
    terraformEnv: resolveModuleCredentialEnv(ctx.payload, { sshKeyDir: ctx.tmpdir }),
    downloadExternalModules: undefined,
    toolsNetwork: ctx.payload.toolsNetwork,
    repeatedLiteralThreshold: ctx.payload.repeatedLiteralThreshold,
  });

  const threshold = (ctx.payload.severityThreshold as Severity | undefined) ?? "low";
  return annotateConcerns(
    outcomes.flatMap((o) => o.concerns),
    { cwd, minRank: SEVERITY_RANK[threshold], inScope: inChangedFiles(changed), isTerraform },
  );
}

/**
 * The scan delta of a pull request: the base scanned with the same scanners and
 * configuration as the head, in a detached worktree so the checkout the agent
 * works in is never touched, and the two concern sets matched (`scanDelta.ts`).
 *
 * The base is the merge base of the PR's base commit and HEAD, which is the base
 * commit itself on GitHub's `refs/pull/N/merge` checkout and the fork point on a
 * head checkout — "what this PR changed" either way.
 *
 * Undefined when the base commit is not in the clone (a shallow checkout) or the
 * worktree cannot be made. The run then gates as it always has, and says why.
 */
export async function runScanDelta(
  ctx: LocalToolContext,
  pr: Pick<PullRequestRunContext, "baseSha" | "headSha">,
  headConcerns: Concern[],
  scanners: ScanScanners = realScanners,
): Promise<GateDelta | undefined> {
  const cwd = ctx.payload.cwd ?? process.cwd();
  if (run("git", ["cat-file", "-e", `${pr.baseSha}^{commit}`], cwd).status !== 0) {
    log.warning(
      `» scan delta: base commit ${pr.baseSha.slice(0, 7)} is not in this clone — ` +
        "every finding is treated as new. `fetch-depth: 0` on actions/checkout restores the delta.",
    );
    return undefined;
  }
  const mergeBase = run("git", ["merge-base", pr.baseSha, "HEAD"], cwd).stdout.trim() || pr.baseSha;
  const prefix = run("git", ["rev-parse", "--show-prefix"], cwd).stdout.trim();

  // a fresh parent from mkdtemp, the worktree in a not-yet-existing child: git
  // refuses to add a worktree at a path that exists, and a predictable name is
  // one a local actor could pre-create.
  const parent = mkdtempSync(join(ctx.tmpdir, "scan-delta-base-"));
  const worktree = join(parent, "wt");
  if (run("git", ["worktree", "add", "--detach", worktree, mergeBase], cwd).status !== 0) {
    rmSync(parent, { recursive: true, force: true });
    log.warning("» scan delta: could not check out the base — every finding is treated as new.");
    return undefined;
  }
  const started = Date.now();
  try {
    const baseCwd = prefix ? join(worktree, prefix) : worktree;
    const changed = diffScope(ctx, cwd, scanners);
    const baseConcerns = existsSync(baseCwd)
      ? await scanTree(ctx, baseCwd, changed, scanners, reviewedConcern)
      : [];
    const moved = new Map<string, MovedBlock[]>();
    const modules = new Map<string, Map<string, string>>();
    const addresses = new Map<string, Set<string>>();
    const readHead = repoFileReader(cwd);
    for (const rel of walkTfFiles(cwd)) {
      const src = readHead(rel);
      if (src === null) continue;
      const dir = posix.dirname(rel.replace(/\\/g, "/"));
      const key = dir === "." ? "" : dir;
      moved.set(key, [...(moved.get(key) ?? []), ...parseMovedBlocks(src)]);
      modules.set(key, new Map([...(modules.get(key) ?? []), ...localModuleSources(src)]));
      const set = addresses.get(key) ?? new Set<string>();
      for (const a of declaredAddresses(src)) set.add(a);
      addresses.set(key, set);
    }
    const delta = computeScanDelta({
      base: baseConcerns.filter((c) => !c.suppression),
      head: headConcerns.filter((c) => !c.suppression),
      readBase: repoFileReader(baseCwd),
      readHead,
      moved,
      moduleSources: (dir) => modules.get(dir) ?? new Map(),
      headAddresses: (dir) => addresses.get(dir) ?? new Set(),
    });
    log.info(
      `» scan delta: ${delta.introduced.length} introduced, ${delta.resolved.length} resolved, ` +
        `${delta.unchanged.length} unchanged vs ${mergeBase.slice(0, 7)} (base scan ${Date.now() - started}ms)`,
    );
    return { ...delta, baseSha: mergeBase, headSha: pr.headSha };
  } finally {
    run("git", ["worktree", "remove", "--force", worktree], cwd);
    rmSync(parent, { recursive: true, force: true });
  }
}

/**
 * Record the gate scan on the session. A failure leaves `gateConcerns` unset —
 * the outputs then read "not scanned", never a pass — and must not stop the run.
 *
 * With `review`, the run reviews that pull request: the base is scanned too and
 * the gate then judges only the findings the PR introduced.
 */
export async function captureGateScan(
  ctx: LocalToolContext,
  scanners: ScanScanners = realScanners,
  review?: Pick<PullRequestRunContext, "baseSha" | "headSha">,
): Promise<void> {
  const checkout = ctx.payload.cwd ?? process.cwd();
  const before = initArtefacts(checkout);
  try {
    await captureGateScanInner(ctx, scanners, review);
  } finally {
    removeNewInitArtefacts(checkout, before);
  }
}

const INIT_ARTEFACTS = new Set([".terraform", ".terraform.lock.hcl"]);

interface InitArtefacts {
  /** init output git neither tracks nor ignores. */
  untracked: Set<string>;
  /** committed lock files with uncommitted changes. */
  modifiedLocks: Set<string>;
}

/**
 * The `terraform init` output in the checkout, as repo-relative paths; null
 * outside a git checkout. A committed lock file counts once it is modified:
 * init adds the runner's platform hash to one made on another platform (a
 * lock file from a Mac lacks the linux hash).
 */
function initArtefacts(cwd: string): InitArtefacts | null {
  const r = run("git", ["status", "--porcelain=v1", "-z", "--untracked-files=normal"], cwd);
  if (r.status !== 0) return null;
  const entries = r.stdout.split("\0");
  const isArtefact = (p: string) => INIT_ARTEFACTS.has(posix.basename(p.replace(/\/$/, "")));
  return {
    untracked: new Set(
      entries
        .filter((e) => e.startsWith("?? "))
        .map((e) => e.slice(3))
        .filter(isArtefact),
    ),
    modifiedLocks: new Set(
      entries
        .filter((e) => e[1] === "M" && e[2] === " ")
        .map((e) => e.slice(3))
        .filter((p) => posix.basename(p) === ".terraform.lock.hcl"),
    ),
  };
}

/**
 * Undo what the gate scan's init did to the checkout: remove the artefacts it
 * created and restore the committed lock files it changed. Validate inits every
 * root in place, and a checkout that is dirty before the agent starts makes
 * `checkout_pr` refuse — or, on a committing run, ships the change in the fix.
 * What was there before the scan is left alone.
 */
function removeNewInitArtefacts(cwd: string, before: InitArtefacts | null): void {
  if (!before) return;
  const top = run("git", ["rev-parse", "--show-toplevel"], cwd).stdout.trim();
  const after = initArtefacts(cwd);
  const created = [...(after?.untracked ?? [])].filter((p) => !before.untracked.has(p));
  const changed = [...(after?.modifiedLocks ?? [])].filter((p) => !before.modifiedLocks.has(p));
  if (!top || created.length + changed.length === 0) return;
  for (const p of created) rmSync(join(top, p), { recursive: true, force: true });
  if (changed.length > 0) run("git", ["checkout", "--", ...changed], top);
  resetTerraformInitCache();
  log.info(
    `» findings gate: removed ${created.length} terraform init artefact(s) from the checkout` +
      (changed.length ? `, restored ${changed.length} committed lock file(s)` : ""),
  );
}

async function captureGateScanInner(
  ctx: LocalToolContext,
  scanners: ScanScanners,
  review: Pick<PullRequestRunContext, "baseSha" | "headSha"> | undefined,
): Promise<void> {
  try {
    const concerns = await runGateScan(ctx, scanners, review ? reviewedConcern : undefined);
    if (!concerns) return;
    if (review) {
      // a failed base scan must not cost the run its gate: it falls back to
      // judging every finding, as a run without a delta always has.
      try {
        const delta = await runScanDelta(ctx, review, concerns, scanners);
        if (delta) scanSessionOf(ctx.toolState).gateDelta = delta;
      } catch (error) {
        log.warning(`» scan delta: base scan failed, every finding is treated as new — ${error}`);
      }
    }
    const session = scanSessionOf(ctx.toolState);
    // the baseline is part of the verdict, so it is resolved NOW too — from the
    // tree and git state as invoked, before the agent can change either.
    session.gateBaseline = loadBaselineForRun(
      process.env.GITHUB_WORKSPACE ?? ctx.payload.cwd ?? process.cwd(),
    );
    const cwd = ctx.payload.cwd ?? process.cwd();
    const lineageOf = lineageResolver(repoFileReader(cwd));
    session.gateLineage = new Map(concerns.map((c) => [c.id, lineageOf(c)]));
    session.gateResolved = loadResolvedLedger(cwd);
    session.gateConcerns = concerns;
    const active = concerns.filter((c) => !c.suppression).length;
    log.info(`» findings gate: scanned ${active} concern(s) before the agent started`);
  } catch (error) {
    log.warning(`» findings gate: scan failed, findings-* outputs will be unset — ${error}`);
  }
}

/**
 * A gate-configured scan of `cwd` for the suggestion prover: the same scanners,
 * threshold and suppressions as the gate, over the whole tree (the prover
 * compares two trees, so scoping would only hide what a suggestion broke).
 * Active concerns only.
 */
export async function scanForProof(
  ctx: LocalToolContext,
  cwd: string,
  scanners: ScanScanners = realScanners,
): Promise<Concern[]> {
  return (await scanTree(ctx, cwd, null, scanners, reviewedConcern)).filter((c) => !c.suppression);
}
