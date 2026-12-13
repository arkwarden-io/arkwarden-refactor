import { existsSync } from "node:fs";
import { posix } from "node:path";
import { walkTfFiles } from "#app/mcp/modules";
import { completeRange, fetchCommit, hasCommit, mergeBaseOf } from "#app/mcp/terraform/baseHistory";
import { loadBaselineForRun, loadResolvedLedger } from "#app/mcp/terraform/baseline";
import { checkOutDetached, relativeToPrefix, scanPrefix } from "#app/mcp/terraform/gitScope";
import { initArtefacts, removeNewInitArtefacts } from "#app/mcp/terraform/initArtefacts";
import { lineageResolver, repoFileReader } from "#app/mcp/terraform/lineage";
import type { PlanFile } from "#app/mcp/terraform/plan";
import { annotateConcerns, inChangedFiles } from "#app/mcp/terraform/reportedConcerns";
import type { ScanContext, ScanPayload } from "#app/mcp/terraform/scanContext";
import { coverageGaps, ranSet } from "#app/mcp/terraform/scanCoverage";
import {
  computeScanDelta,
  declaredAddresses,
  type GateDelta,
  localModuleSources,
  type MovedBlock,
  parseMovedBlocks,
} from "#app/mcp/terraform/scanDelta";
import { runScannersCached } from "#app/mcp/terraform/scannerCache";
import {
  changedTerraformFiles,
  initFailures,
  type RunScannersOptions,
} from "#app/mcp/terraform/scanners";
import { scanAddedSecrets } from "#app/mcp/terraform/secretScan";
import { run } from "#app/mcp/terraform/subprocess";
import { readSuppliedPlan } from "#app/mcp/terraform/suppliedPlan";
import {
  applySuppressionReview,
  reviewScannerSuppressions,
} from "#app/mcp/terraform/suppressionReview";
import {
  inlineAcceptedForRun,
  inlineDirectiveKey,
  inlineDirectivesOf,
  type Suppression,
} from "#app/mcp/terraform/suppressions";
import { scopeFor, treeLayout } from "#app/mcp/terraform/treeLayout";
import {
  type Concern,
  isReviewedTerraformFile,
  type ScannerOutcome,
  SEVERITY_RANK,
  type Severity,
} from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";
import { unreadableGateConfigReason } from "#app/utils/config/baseRefConfig";
import { gateBase } from "#app/utils/config/gateBaseRef";
import type { ScanConfig } from "#app/utils/config/scanConfig";
import { resolveToolSelection } from "#app/utils/config/toolSelection";
import type { PullRequestRunContext } from "#app/utils/github/pullRequestEvent";
import { runnerEnv } from "#app/utils/processEnv";
import { resolveModuleCredentialEnv } from "#app/utils/setup/registryAuth";

/** The scanner entry points a scan runs through; tests pass doubles. */
export interface ScanScanners {
  runScannersCached: typeof runScannersCached;
  changedTerraformFiles: typeof changedTerraformFiles;
}

const realScanners: ScanScanners = { runScannersCached, changedTerraformFiles };

/**
 * What the gate scan reads from the run: its settings, its temporary directory,
 * and the plan the workflow supplied. The host reads that plan once for the run
 * and passes it in here, so every scan judges the same one; without it the scan
 * reads the plan itself (`readSuppliedPlan`).
 */
export interface GateScanContext extends ScanContext {
  payload: ScanPayload & Pick<ScanConfig, "scanScope" | "severityThreshold">;
  suppliedPlan?: () => PlanFile | undefined;
  /**
   * The run's log counts findings without naming them (a public repository): the gaps the scan
   * logs are then the `counted` ones.
   */
  countsOnly?: boolean;
}

/**
 * What the findings gate's scan found, for the host to record ({@link scanGate}).
 * Each field is set in the order listed, and one the scan did not reach (it
 * failed first) is absent:
 *
 *   - `delta`: a reviewed pull request's delta against its base; absent on
 *     every other run, and when the base could not be scanned.
 *   - `baseline`: the findings baseline, resolved with the scan from the tree
 *     and git state as invoked.
 *   - `lineage`: each concern's lineage key (`lineage.ts`), by concern id.
 *   - `resolved`: the baseline file's resolved ledger.
 *   - `concerns`: the gate's concern set, at the configured threshold and scope.
 *   - `coverage`: what the scan could not look at (`scanCoverage.ts`): `gaps`, and `counted`, the
 *     same gaps in the same order as a surface that counts findings says them (one that names a
 *     finding, an inline suppression directive the PR adds or a planned name that breaks a
 *     rule, says it without naming it).
 *   - `inconclusive`: set only when the scan failed: why the gate judged nothing.
 */
export interface GateScanResult {
  delta?: GateDelta;
  baseline?: { keys: Set<string> | null; note?: string };
  lineage?: Map<string, string>;
  resolved?: Map<string, string>;
  concerns?: Concern[];
  coverage?: { gaps: string[]; counted: string[] };
  inconclusive?: string[];
}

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
  ctx: GateScanContext,
  scanners: ScanScanners = realScanners,
): Promise<Concern[] | undefined> {
  return (await gateScanOf(ctx, scanners))?.head;
}

/** {@link runGateScan} with what the scan could not look at (`scanCoverage.ts`). */
async function gateScanOf(
  ctx: GateScanContext,
  scanners: ScanScanners,
): Promise<ScannedGate | undefined> {
  const cwd = ctx.payload.cwd ?? process.cwd();
  if (walkTfFiles(cwd).length === 0) return undefined;
  let outcomes: ScannerOutcome[] = [];
  const head = await scanTree(
    ctx,
    cwd,
    diffScope(ctx, cwd, scanners),
    scanners,
    undefined,
    undefined,
    (o) => {
      outcomes = o;
    },
    inlineAcceptedForRun(cwd),
    true,
  );
  const failures = initFailures(cwd);
  return {
    head,
    gaps: coverageGaps(outcomes, failures),
    counted: coverageGaps(outcomes, failures, { countsOnly: true }),
  };
}

/** The gate's scan: what it found, and its gaps as {@link GateScanResult}'s `coverage` holds them. */
interface ScannedGate {
  head: Concern[];
  delta?: GateDelta;
  gaps: string[];
  counted: string[];
}

/** What a pull-request review judges: its own file scope, JSON syntax included. */
const reviewedConcern = (c: Concern): boolean => isReviewedTerraformFile(c.location.file);

/** the changed-file set a `scan_scope: diff` run keeps; null = everything. */
function diffScope(ctx: GateScanContext, cwd: string, scanners: ScanScanners): Set<string> | null {
  return (ctx.payload.scanScope ?? "full") === "diff" ? scanners.changedTerraformFiles(cwd) : null;
}

/**
 * One gate-configured scan of the tree at `cwd`, kept to `changed` when set.
 * `scope` limits it to those directories (`scopeFor`).
 */
async function scanTree(
  ctx: GateScanContext,
  cwd: string,
  changed: Set<string> | null,
  scanners: ScanScanners,
  isTerraform?: (c: Concern) => boolean,
  scope?: string[],
  onOutcomes?: (outcomes: ScannerOutcome[]) => void,
  inlineAccepted?: (directive: Suppression) => boolean,
  /** the scan of a pull request's own code: its scanner suppressions come from the target branch */
  reviewSuppressions = false,
): Promise<Concern[]> {
  const options: RunScannersOptions = {
    selection: resolveToolSelection(ctx.payload),
    terraformEnv: resolveModuleCredentialEnv(ctx.payload, { sshKeyDir: ctx.tmpdir }),
    downloadExternalModules: undefined,
    toolsNetwork: ctx.payload.toolsNetwork,
    repeatedLiteralThreshold: ctx.payload.repeatedLiteralThreshold,
    identifierStyle: ctx.payload.identifierStyle,
    naming: ctx.payload.naming,
    // The supplied plan describes the HEAD, and the base is scanned with the same one: a plan
    // finding is placed on the block its address maps to, so on the base it is found wherever
    // that resource already had a name built from variables, and reads as unchanged. Scanned
    // without it, the base would have no plan findings and every create in the plan would count
    // as introduced by the PR, pre-existing advisory convention misses included. A resource the
    // base lacks, or whose name it wrote as a literal, maps to nothing there: introduced.
    plan: ctx.suppliedPlan ? ctx.suppliedPlan() : readSuppliedPlan(ctx),
    varFiles: ctx.payload.varFiles,
    ...(scope ? { scope } : {}),
  };
  const scanned = await scanners.runScannersCached(cwd, options);
  // a finding a skip comment or scanner config of this change hid is raised again, and a scanner
  // whose suppressions could not be checked is reported as not run (a coverage gap)
  const outcomes = reviewSuppressions
    ? applySuppressionReview(
        scanned,
        await reviewScannerSuppressions(cwd, scanned, options, ctx.tmpdir, {
          scan: scanners.runScannersCached,
        }),
      )
    : scanned;
  onOutcomes?.(outcomes);

  const threshold = (ctx.payload.severityThreshold as Severity | undefined) ?? "low";
  return annotateConcerns(
    outcomes.flatMap((o) => o.concerns),
    {
      cwd,
      minRank: SEVERITY_RANK[threshold],
      inScope: inChangedFiles(changed),
      isTerraform,
      inlineAccepted,
    },
  );
}

/**
 * The inline suppression directives the base tree already carries, as keys
 * (`inlineDirectiveKey`). A directive in the head that is not among them was
 * written by the pull request under review; like a waiver in the suppression
 * policy it applies once merged, so the review does not let it silence the
 * finding it sits above.
 */
function reviewedInlineKeys(base: BaseCheckout): Set<string> {
  const read = repoFileReader(base.cwd);
  const keys = new Set<string>();
  for (const rel of walkTfFiles(base.cwd)) {
    const content = read(rel);
    if (content === null) continue;
    for (const d of inlineDirectivesOf(content, rel)) keys.add(inlineDirectiveKey(content, d));
  }
  return keys;
}

/** The head's inline directives that the base does not carry, as `file:line rule`. */
function unreviewedInlineDirectives(cwd: string, reviewed: ReadonlySet<string>): string[] {
  const read = repoFileReader(cwd);
  const out: string[] = [];
  for (const rel of walkTfFiles(cwd)) {
    const content = read(rel);
    if (content === null) continue;
    for (const d of inlineDirectivesOf(content, rel)) {
      if (!reviewed.has(inlineDirectiveKey(content, d))) out.push(`${rel}:${d.line} ${d.rule}`);
    }
  }
  return out;
}

/** The PR's base, checked out beside the head. */
interface BaseCheckout {
  mergeBase: string;
  cwd: string;
  close: () => void;
}

/**
 * Check out the base of a pull request in a detached worktree, so the checkout
 * the agent works in is never touched. The base is the merge base of the PR's
 * base commit and HEAD, which is the base commit itself on GitHub's
 * `refs/pull/N/merge` checkout and the fork point on a head checkout — "what
 * this PR changed" either way. A shallow checkout is made whole enough first:
 * the base commit and the fork point are fetched when the clone lacks them
 * (`baseHistory.ts`). Undefined when that fails or the worktree cannot be made:
 * the run then gates as it always has, and says why.
 */
async function checkOutBase(
  cwd: string,
  pr: Pick<PullRequestRunContext, "baseSha">,
  tmp: string,
): Promise<BaseCheckout | undefined> {
  // a shallow checkout is enough: the base commit and the fork point are fetched
  // here when the clone lacks them, instead of every run cloning the full history
  if (!hasCommit(cwd, pr.baseSha) && !(await fetchCommit(cwd, pr.baseSha))) {
    log.warning(
      `» scan delta: base commit ${pr.baseSha.slice(0, 7)} is not in this clone and could not be fetched — ` +
        "every finding is treated as new. `fetch-depth: 0` on actions/checkout restores the delta.",
    );
    return undefined;
  }
  const mergeBase = (await mergeBaseOf(cwd, pr.baseSha)) ?? pr.baseSha;
  const worktree = await checkOutDetached({ cwd, ref: mergeBase, tmp, label: "scan-delta-base" });
  if (!worktree) {
    log.warning("» scan delta: could not check out the base — every finding is treated as new.");
    return undefined;
  }
  return { mergeBase, cwd: worktree.cwd, close: worktree.close };
}

/** Every file the PR changed, relative to `cwd`; null when git cannot say. */
function changedSince(cwd: string, mergeBase: string): string[] | null {
  const diff = run("git", ["diff", "--name-only", "--no-renames", mergeBase, "HEAD"], cwd);
  if (diff.status !== 0) return null;
  const prefix = scanPrefix(cwd);
  return diff.stdout
    .split("\n")
    .map((f) => f.trim())
    .filter((f) => f !== "")
    .flatMap((f) => relativeToPrefix(f, prefix) ?? []);
}

/**
 * The directories both scans of a review cover: the root modules the PR's
 * changes reach, on either side, with their local modules. A root the PR cannot
 * reach has the same findings on both sides, so scanning it changes no count
 * the review reports or the gate judges — only how long it takes. Undefined
 * (the whole tree) when the change cannot be attributed.
 */
function reviewScope(ctx: GateScanContext, cwd: string, base: BaseCheckout): string[] | undefined {
  const changed = changedSince(cwd, base.mergeBase);
  if (!changed) return undefined;
  const head = treeLayout(cwd, ctx.payload.varFiles);
  const scope = scopeFor([head, treeLayout(base.cwd, ctx.payload.varFiles)], changed);
  if (!scope) {
    log.info("» scan delta: a scanner setting changed — scanning every root module");
    return undefined;
  }
  const reached = head.roots.filter((r) => scope.includes(r.dir)).length;
  log.info(
    `» scan delta: scanning the ${reached} of ${head.roots.length} root module(s) this change reaches`,
  );
  return scope;
}

/**
 * The head and base scans of a pull request, run together and over the same
 * scope, and the delta between them (`scanDelta.ts`). Undefined when the
 * checkout has no Terraform. No delta when the base could not be checked out
 * or scanned: the run then gates every finding, as a run without one always has.
 */
async function reviewScans(
  ctx: GateScanContext,
  pr: Pick<PullRequestRunContext, "baseSha" | "headSha">,
  scanners: ScanScanners,
): Promise<ScannedGate | undefined> {
  const cwd = ctx.payload.cwd ?? process.cwd();
  if (walkTfFiles(cwd).length === 0) return undefined;
  const base = await checkOutBase(cwd, pr, ctx.tmpdir);
  const headReader = repoFileReader(cwd);
  const readHeadFile = (rel: string) => headReader(rel) ?? "";
  let headOutcomes: ScannerOutcome[] = [];
  let baseOutcomes: ScannerOutcome[] = [];
  // what the secrets scan could not do, which is a gap too
  const secretGaps: string[] = [];
  try {
    const changed = diffScope(ctx, cwd, scanners);
    const scope = base ? reviewScope(ctx, cwd, base) : undefined;
    const reviewedInline = base ? reviewedInlineKeys(base) : undefined;
    const started = Date.now();
    const scanBase = async (b: BaseCheckout) =>
      existsSync(b.cwd)
        ? scanTree(ctx, b.cwd, changed, scanners, reviewedConcern, scope, (o) => {
            baseOutcomes = o;
          })
        : [];
    // settled, not `all`: a failed head scan must not leave the base scanning
    // a worktree the `finally` below removes
    const [head, baseScan, secrets] = await Promise.allSettled([
      scanTree(
        ctx,
        cwd,
        changed,
        scanners,
        reviewedConcern,
        scope,
        (o) => {
          headOutcomes = o;
        },
        reviewedInline
          ? (d) => reviewedInline.has(inlineDirectiveKey(readHeadFile(d.file ?? ""), d))
          : undefined,
        true,
      ),
      base ? scanBase(base) : Promise.resolve([]),
      secretsOf(ctx, cwd, base, secretGaps),
    ]);
    if (head.status === "rejected") throw head.reason;
    const failures = initFailures(cwd);
    const gaps = [...coverageGaps(headOutcomes, failures), ...secretGaps];
    const counted = [...coverageGaps(headOutcomes, failures, { countsOnly: true }), ...secretGaps];
    /** a gap, and how a surface that counts findings says it (the same when it names none) */
    const gap = (text: string, countedText = text) => {
      gaps.push(text);
      counted.push(countedText);
    };
    if (reviewedInline) {
      const pending = unreviewedInlineDirectives(cwd, reviewedInline);
      if (pending.length > 0) {
        const shown = pending.slice(0, 5).join(", ");
        const more = pending.length > 5 ? ` and ${pending.length - 5} more` : "";
        const effect =
          "they apply once merged, so what a scanner's own skip comment hides is raised again as open";
        gap(
          `this pull request adds ${pending.length} inline suppression directive(s) (${shown}${more}); ${effect}`,
          `this pull request adds ${pending.length} inline suppression directive(s); ${effect}`,
        );
      }
    } else if (head.value.some((c) => c.suppression?.source === "inline")) {
      gap(
        "the base could not be checked out, so inline suppression directives could not be told from " +
          "the ones this pull request adds",
      );
    }
    if (!base) return { head: head.value, gaps, counted };
    const added = secrets.status === "fulfilled" ? secrets.value : [];
    if (baseScan.status === "rejected") {
      log.warning(
        `» scan delta: base scan failed, every finding is treated as new — ${baseScan.reason}`,
      );
      return { head: head.value, gaps, counted };
    }
    // A delta compares what the head's scanners found with what the base's did.
    // If a scanner ran on one side only, its findings are missing from the other:
    // absent from the head they would read as RESOLVED, absent from the base as
    // introduced. Judge the head on its own findings instead, as when there is no
    // base, and say so.
    if (ranSet(headOutcomes) !== ranSet(baseOutcomes)) {
      log.warning(
        "» scan delta: the same scanners did not run on the base and the head " +
          `(base: [${ranSet(baseOutcomes)}], head: [${ranSet(headOutcomes)}]) — no delta, every finding is judged on the head`,
      );
      gap("the base and head scans ran different scanners, so no delta was computed");
      return { head: head.value, gaps, counted };
    }
    const delta = deltaOf(cwd, base, head.value, baseScan.value);
    // every secret the PR's commits add is introduced by the PR
    delta.introduced.push(...added.map((concern) => ({ concern, address: null })));
    log.info(
      `» scan delta: ${delta.introduced.length} introduced, ${delta.resolved.length} resolved, ` +
        `${delta.unchanged.length} unchanged vs ${base.mergeBase.slice(0, 7)} ` +
        `(base and head scanned in ${Date.now() - started}ms)`,
    );
    return {
      head: [...head.value, ...added],
      delta: { ...delta, baseSha: base.mergeBase, headSha: pr.headSha },
      gaps,
      counted,
    };
  } finally {
    base?.close();
  }
}

/**
 * The secrets the PR's commits add, when `tools_enabled` names betterleaks
 * (`secretScan.ts`): in every file the PR changes, not only Terraform, with the
 * gate's threshold and the repository's suppressions applied.
 */
async function secretsOf(
  ctx: GateScanContext,
  cwd: string,
  base: BaseCheckout | undefined,
  gaps: string[],
): Promise<Concern[]> {
  if (!resolveToolSelection(ctx.payload).enabled("betterleaks")) return [];
  if (!base) {
    log.info("» betterleaks: no base commit to scan from — secrets were not scanned");
    gaps.push("betterleaks did not run: no base commit to scan from");
    return [];
  }
  // the secrets scan reads the PR's commits, so a shallow clone is deepened until
  // they are all there: a commit cut off at the boundary would read as adding the
  // whole tree
  if (!(await completeRange(cwd, base.mergeBase))) {
    log.warning("» betterleaks did not run: the pull request's commits could not be fetched");
    gaps.push("betterleaks did not run: the pull request's commits could not be fetched");
    return [];
  }
  const scan = await scanAddedSecrets(cwd, base.mergeBase, ctx.tmpdir);
  // a scan that did not finish still reports what it found
  if (!scan.ran) {
    log.warning(`» betterleaks did not run fully — ${scan.reason}`);
    gaps.push(`betterleaks did not run fully: ${scan.reason}`);
  }
  log.info(`» betterleaks: ${scan.concerns.length} secret(s) added by this pull request`);
  const threshold = (ctx.payload.severityThreshold as Severity | undefined) ?? "low";
  return annotateConcerns(scan.concerns, {
    cwd,
    minRank: SEVERITY_RANK[threshold],
    isTerraform: () => true,
  });
}

/** Match the two scans (`scanDelta.ts`), with what the head's configuration says moved. */
function deltaOf(cwd: string, base: BaseCheckout, head: Concern[], baseConcerns: Concern[]) {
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
  const readBase = repoFileReader(base.cwd);
  const baseAddresses = new Map<string, Set<string>>();
  for (const rel of walkTfFiles(base.cwd)) {
    const src = readBase(rel);
    if (src === null) continue;
    const dir = posix.dirname(rel.replace(/\\/g, "/"));
    const key = dir === "." ? "" : dir;
    const set = baseAddresses.get(key) ?? new Set<string>();
    for (const a of declaredAddresses(src)) set.add(a);
    baseAddresses.set(key, set);
  }
  return computeScanDelta({
    base: baseConcerns.filter((c) => !c.suppression),
    head: head.filter((c) => !c.suppression),
    readBase,
    readHead,
    moved,
    moduleSources: (dir) => modules.get(dir) ?? new Map(),
    headAddresses: (dir) => addresses.get(dir) ?? new Set(),
    baseAddresses: (dir) => baseAddresses.get(dir) ?? new Set(),
  });
}

/**
 * The findings gate's scan, with what it found ({@link GateScanResult}) for the
 * host to record. Undefined when the checkout has no Terraform. A failure is
 * returned as `inconclusive` (never a pass, and no `concerns`) and must not
 * stop the run.
 *
 * With `review`, the run reviews that pull request: the base is scanned too and
 * the gate then judges only the findings the PR introduced.
 */
export async function scanGate(
  ctx: GateScanContext,
  scanners: ScanScanners = realScanners,
  review?: Pick<PullRequestRunContext, "baseSha" | "headSha">,
): Promise<GateScanResult | undefined> {
  const checkout = ctx.payload.cwd ?? process.cwd();
  const before = initArtefacts(checkout);
  try {
    return await scanGateInner(ctx, scanners, review);
  } finally {
    removeNewInitArtefacts(checkout, before, "findings gate");
  }
}

async function scanGateInner(
  ctx: GateScanContext,
  scanners: ScanScanners,
  review: Pick<PullRequestRunContext, "baseSha" | "headSha"> | undefined,
): Promise<GateScanResult | undefined> {
  const result: GateScanResult = {};
  try {
    // a review scans its base too, and the gate then judges only what the PR
    // introduced
    const scanned: ScannedGate | undefined = review
      ? await reviewScans(ctx, review, scanners)
      : await gateScanOf(ctx, scanners);
    if (!scanned) return undefined;
    const concerns = scanned.head;
    if (scanned.delta) result.delta = scanned.delta;
    // the baseline is part of the verdict, so it is resolved NOW too — from the
    // tree and git state as invoked, before the agent can change either.
    result.baseline = loadBaselineForRun(
      runnerEnv.GITHUB_WORKSPACE ?? ctx.payload.cwd ?? process.cwd(),
    );
    const cwd = ctx.payload.cwd ?? process.cwd();
    const lineageOf = lineageResolver(repoFileReader(cwd));
    result.lineage = new Map(concerns.map((c) => [c.id, lineageOf(c)]));
    result.resolved = loadResolvedLedger(cwd);
    result.concerns = concerns;
    // gate settings that fell back to the defaults for want of a readable base are not the
    // repo's own: what the scan judged against is unknown, so a pass cannot stand.
    const configGap = unreadableGateConfigReason(cwd, gateBase());
    const gaps = configGap ? [...scanned.gaps, configGap] : scanned.gaps;
    const counted = configGap ? [...scanned.counted, configGap] : scanned.counted;
    result.coverage = { gaps, counted };
    if (gaps.length > 0) {
      log.warning(
        `» findings gate: the scan did not cover everything, so a passing gate is inconclusive — ${(ctx.countsOnly ? counted : gaps).join("; ")}`,
      );
    }
    const active = concerns.filter((c) => !c.suppression).length;
    log.info(`» findings gate: scanned ${active} concern(s) before the agent started`);
  } catch (error) {
    // a gate that crashed has not judged anything: it is inconclusive, never a pass and
    // never "not evaluated", so block_on_inconclusive stops the step and the report says so.
    const reason = error instanceof Error ? error.message : String(error);
    result.inconclusive = [`findings scan failed: ${reason}`];
    log.warning(`» findings gate: scan failed, so findings-gate is inconclusive — ${reason}`);
  }
  return result;
}

/**
 * A gate-configured scan of `cwd` for the suggestion prover: the same scanners,
 * threshold and suppressions as the gate, over the whole tree (the prover
 * compares two trees, so scoping would only hide what a suggestion broke).
 * Active concerns only.
 */
export async function scanForProof(
  ctx: GateScanContext,
  cwd: string,
  files?: string[],
  scanners: ScanScanners = realScanners,
): Promise<Concern[]> {
  const scope = files
    ? (scopeFor([treeLayout(cwd, ctx.payload.varFiles)], files) ?? undefined)
    : undefined;
  return (await scanTree(ctx, cwd, null, scanners, reviewedConcern, scope)).filter(
    (c) => !c.suppression,
  );
}
