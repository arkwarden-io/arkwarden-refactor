/**
 * Where the findings gate's scan meets the agent's scan session.
 *
 * The gate scan (`gateScan.ts`) returns what it found and writes nothing; this
 * records it on the session, where end-of-run reporting and the agent's tools
 * read it (`gateConcerns`, `gateDelta`, `gateBaseline`, ...), and hands the
 * scan the plan the run keeps in the session (`suppliedPlanFor`).
 */

import type { LocalToolContext } from "#app/mcp/localContext";
import {
  type GateScanContext,
  type GateScanResult,
  type ScanScanners,
  scanGate,
} from "#app/mcp/terraform/gateScan";
import { type ScanSession, scanSessionOf } from "#app/mcp/terraform/scanSession";
import { suppliedPlanFor } from "#app/mcp/terraform/suppliedPlanSession";
import type { PullRequestRunContext } from "#app/utils/github/pullRequestEvent";

/** The gate scan's view of a tool context: the plan comes from the session. */
export function gateScanContext(
  ctx: Pick<LocalToolContext, "payload" | "tmpdir" | "toolState">,
): GateScanContext {
  return { payload: ctx.payload, tmpdir: ctx.tmpdir, suppliedPlan: () => suppliedPlanFor(ctx) };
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
  scanners?: ScanScanners,
  review?: Pick<PullRequestRunContext, "baseSha" | "headSha">,
): Promise<void> {
  seedGateScan(ctx.toolState, await scanGate(gateScanContext(ctx), scanners, review));
}
