/**
 * The plan the workflow supplied, read once for the run and kept in the scan
 * session (`ScanSession.suppliedPlan`).
 *
 * `suppliedPlan.ts` reads the plan; this keeps the first read, so the gate scan,
 * the agent's scan, the standards report and the ✗→✓ re-scan all judge the same
 * plan even once the file is gone. The scans take it from here through a
 * function their host passes in; scan code never writes the session itself.
 */

import type { PlanFile } from "#app/mcp/terraform/plan";
import type { ScanPayload } from "#app/mcp/terraform/scanContext";
import { type ScanSession, scanSessionOf } from "#app/mcp/terraform/scanSession";
import { readSuppliedPlan } from "#app/mcp/terraform/suppliedPlan";

/**
 * The plan the workflow supplied, or undefined when it supplied none (or the
 * repository has not opted in to the rules that read one). The first call reads;
 * every later call in the run returns the same plan, absent or not.
 */
export function suppliedPlanFor(ctx: {
  payload: Pick<ScanPayload, "cwd" | "naming">;
  toolState: { scanSession?: ScanSession };
}): PlanFile | undefined {
  if (!ctx.payload.naming) return undefined;
  const session = scanSessionOf(ctx.toolState);
  if (session.suppliedPlan) return session.suppliedPlan.plan;
  const plan = readSuppliedPlan(ctx);
  session.suppliedPlan = { plan };
  return plan;
}
