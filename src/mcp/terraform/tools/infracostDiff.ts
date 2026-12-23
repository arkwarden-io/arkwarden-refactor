import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, skipResult, tool, toolOk } from "#app/mcp/shared";
import {
  type CostBreakdown,
  classifyCostEscalation,
  computeCostDelta,
  infracostBaseline,
  parseInfracostBreakdown,
  parseInfracostResources,
  runInfracostBreakdown,
} from "#app/mcp/terraform/cost";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { notRunReason, resolveToolSelection, untrustedTreeReason } from "#app/scan/index";
import { log } from "#app/utils/cli";
import { actionEnv } from "#app/utils/processEnv";

const InfracostDiffParams = type({});

export interface InfracostRunners {
  runInfracostBreakdown: typeof runInfracostBreakdown;
  infracostBaseline: typeof infracostBaseline;
}

const realRunners: InfracostRunners = { runInfracostBreakdown, infracostBaseline };

export async function runInfracostDiff(
  ctx: LocalToolContext,
  runners: InfracostRunners = realRunners,
) {
  // infracost evaluates the tree through Terraform, and is handed the Infracost key to do it
  if (untrustedTreeReason() !== undefined) {
    return skipResult("tree_untrusted", notRunReason("`infracost`"));
  }
  const selection = resolveToolSelection(ctx.payload);
  if (!selection.enabled("infracost")) {
    return skipResult(
      "infracost_not_enabled",
      `infracost not run: ${selection.offReason("infracost") ?? "disabled by tools_enabled"}`,
    );
  }
  const cwd = ctx.payload.cwd ?? process.cwd();
  const key = actionEnv.INFRACOST_API_KEY || undefined;
  if (!key) {
    return skipResult("infracost_key_unset", "INFRACOST_API_KEY not set — cost analysis is opt-in");
  }
  const network = ctx.payload.toolsNetwork;
  const cur = await runners.runInfracostBreakdown(cwd, key, network);
  // never started where no sandbox exists: not a failure of the estimate, and nothing ran
  if (cur.refused) return skipResult("infracost_not_run", cur.stderr);
  if (cur.missing) return skipResult("infracost_not_installed", "infracost not installed");
  if (cur.status !== 0) {
    return skipResult(
      "infracost_failed",
      `infracost breakdown failed: ${cur.stderr.trim().slice(0, 300) || "unknown error"}`,
    );
  }
  let current: CostBreakdown;
  try {
    current = parseInfracostBreakdown(cur.stdout);
  } catch {
    return skipResult("infracost_parse_error", "could not parse infracost json output");
  }
  const baseline = await runners.infracostBaseline(cwd, key, ctx.tmpdir, network);
  const delta = computeCostDelta(baseline, current);
  // per-resource breakdown (top drivers) for a collapsed <details> in the PR.
  const topResources = parseInfracostResources(cur.stdout).slice(0, 10);
  // record the cost direction for the confidence label.
  scanSessionOf(ctx.toolState).lastCostDirection = delta.direction;
  // escalate to human review when the increase crosses the
  // operator's threshold.
  const escalation = classifyCostEscalation(delta.deltaMonthly, ctx.payload.costIncreaseBlockUsd);
  log.info(
    `» infracost_diff: current ${delta.currentMonthly ?? "?"} ${delta.currency}/mo` +
      (delta.deltaMonthly !== null
        ? `, delta ${delta.deltaMonthly >= 0 ? "+" : ""}${delta.deltaMonthly}`
        : " (no baseline)") +
      (escalation.escalate ? " ⚠ COST ESCALATION (needs-human)" : ""),
  );
  return toolOk({
    ran: true,
    currency: delta.currency,
    current_monthly_cost: delta.currentMonthly,
    baseline_monthly_cost: delta.baselineMonthly,
    monthly_delta: delta.deltaMonthly,
    direction: delta.direction,
    // when true, label the PR needs-human (large spend increase).
    needs_human: escalation.escalate,
    ...(escalation.reason ? { cost_escalation_reason: escalation.reason } : {}),
    // per-resource cost drivers (top 10) for a collapsed <details> block.
    ...(topResources.length ? { top_resource_costs: topResources } : {}),
    ...(delta.deltaMonthly === null
      ? {
          note: "Baseline cost unavailable (no base ref or unpriced) — reporting current monthly cost only.",
        }
      : {}),
  });
}

export function InfracostDiffTool(ctx: LocalToolContext) {
  return tool({
    name: "infracost_diff",
    description:
      "Estimate the monthly cost impact of the remediation. Runs Infracost on the current (fixed) " +
      "Terraform and, when the base branch is resolvable, on the base version too — returning the " +
      "monthly cost delta so a security fix that meaningfully raises spend can be flagged rather than " +
      "merged blindly. Auto-skips (never fails) when INFRACOST_API_KEY is unset, the infracost CLI " +
      "is absent or tools_enabled switches infracost off — cost analysis is opt-in. Call it after the fix is committed and, when it returns " +
      "`ran: true`, fold a one-line cost note into the PR body.",
    parameters: InfracostDiffParams,
    execute: execute(async () => runInfracostDiff(ctx)),
  });
}
