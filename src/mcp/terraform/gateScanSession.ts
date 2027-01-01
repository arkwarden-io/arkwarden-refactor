/**
 * Where the findings gate's scan meets the agent's scan session.
 *
 * The gate scan (`gateScan.ts`) returns what it found and writes nothing; this
 * records it on the session, where end-of-run reporting and the agent's tools
 * read it (`gateConcerns`, `gateDelta`, `gateBaseline`, ...), and hands the
 * scan the plan the run keeps in the session (`suppliedPlanFor`).
 */

import type { LocalToolContext } from "#app/mcp/localContext";
import { judgedCommit } from "#app/mcp/terraform/judgedCommit";
import { type ScanSession, scanSessionOf } from "#app/mcp/terraform/scanSession";
import { suppliedPlanFor } from "#app/mcp/terraform/suppliedPlanSession";
import {
  changedTerraformFiles,
  type GateScanContext,
  type GateScanResult,
  type PullRequestRunContext,
  probedToolVersions,
  run,
  runScanners,
  runScannersCached,
  type ScanScanners,
  scanGate,
} from "#app/scan/index";
import { findingDetailsShown } from "#app/utils/run/findingDetails";

/**
 * The gate scan's view of a tool context: the plan comes from the session, and the scan's log
 * counts findings when the run's surfaces may not name them (`details`).
 */
export function gateScanContext(
  ctx: Pick<LocalToolContext, "payload" | "tmpdir" | "toolState">,
): GateScanContext {
  return {
    payload: ctx.payload,
    tmpdir: ctx.tmpdir,
    suppliedPlan: () => suppliedPlanFor(ctx),
    countsOnly: !findingDetailsShown(ctx.toolState),
  };
}

/**
 * Record a gate scan's result on the session, field by field in the order the
 * scan set them. Nothing is recorded (and no session made) for a checkout with
 * no Terraform, whose outputs stay unset.
 */
function seedGateScan(
  toolState: { scanSession?: ScanSession },
  result: GateScanResult | undefined,
): void {
  if (!result) return;
  const session = scanSessionOf(toolState);
  if (result.delta !== undefined) session.gateDelta = result.delta;
  if (result.baseline !== undefined) session.gateBaseline = result.baseline;
  if (result.lineage !== undefined) session.gateLineage = result.lineage;
  if (result.resolved !== undefined) session.gateResolved = result.resolved;
  if (result.concerns !== undefined) session.gateConcerns = result.concerns;
  if (result.coverage !== undefined) session.gateCoverage = result.coverage;
  if (result.inconclusive !== undefined) session.gateInconclusive = result.inconclusive;
}

/** Trivy reads `.tofu.json` from 0.64. An older one skips the file and still reports that it ran. */
export function trivyReadsTofuJson(): boolean {
  const version = probedToolVersions().find((t) => t.tool === "trivy")?.version;
  const [major = 0, minor = 0] = version?.split(".").map(Number) ?? [];
  return major > 0 || minor >= 64;
}

/**
 * The scan reports `.tofu.json` as unread when Trivy did not run, not when the Trivy that ran is
 * too old to read it: then a review of a tree holding one is Not verified, never a pass.
 */
function recordUnreadTofuJson(ctx: Pick<LocalToolContext, "payload" | "toolState">): void {
  const session = ctx.toolState.scanSession;
  // no coverage means there is no scan to pass: nothing to read, or already inconclusive
  if (!session?.gateCoverage || trivyReadsTofuJson()) return;
  const cwd = ctx.payload.cwd ?? process.cwd();
  const tracked = run("git", ["ls-files", "--", ":(top)*.tofu.json"], cwd);
  if (tracked.status === 0 && !tracked.stdout.trim()) return;
  const gap = "trivy 0.64 or later is needed to read .tofu.json files, and was not found";
  const { gaps, counted } = session.gateCoverage;
  session.gateCoverage = { gaps: [...gaps, gap], counted: [...(counted ?? gaps), gap] };
}

/**
 * A review scans the roots its changes reach. A change that reaches none (a data file read by a
 * computed name, or application code beside a root) would scan nothing, which `terraform validate`
 * reports as a gap: the whole tree is scanned instead.
 */
export function wholeTreeWhenUnreached(scanners: ScanScanners): ScanScanners {
  const widen = <T extends { scope?: string[] | undefined } | undefined>(options: T): T =>
    options?.scope?.length === 0 ? { ...options, scope: undefined } : options;
  return {
    changedTerraformFiles: scanners.changedTerraformFiles,
    runScanners: (cwd, options) => scanners.runScanners(cwd, widen(options)),
    runScannersCached: (cwd, options) => scanners.runScannersCached(cwd, widen(options)),
  };
}

/**
 * Run the findings gate's scan and record it on the session. A failure leaves
 * `gateConcerns` unset and marks the gate inconclusive (`gateInconclusive`) —
 * never a pass — and does not stop the run.
 *
 * With `review`, the run reviews that pull request: the base is scanned too and
 * the gate then judges only the findings the PR introduced.
 */
export async function captureGateScan(
  ctx: LocalToolContext,
  scanners: ScanScanners = { runScannersCached, runScanners, changedTerraformFiles },
  review?: Pick<PullRequestRunContext, "baseSha" | "headSha">,
): Promise<void> {
  // read before the scan: its `terraform init` may write to the tree
  const headSha = judgedCommit(
    ctx.payload.cwd ?? process.cwd(),
    review?.headSha ?? ctx.payload.pullRequest?.headSha,
  );
  const result = await scanGate(
    gateScanContext(ctx),
    review ? wholeTreeWhenUnreached(scanners) : scanners,
    review,
  );
  seedGateScan(ctx.toolState, result);
  if (review) recordUnreadTofuJson(ctx);
  if (result && headSha) scanSessionOf(ctx.toolState).gateHeadSha = headSha;
}
