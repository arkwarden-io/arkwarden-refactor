import { type } from "arktype";
import type { CostDirection } from "#app/mcp/terraform/decisions";
import { checkOutDetached } from "#app/mcp/terraform/gitScope";
import { resolveBaseRef } from "#app/mcp/terraform/paths";
import {
  egressEnvFor,
  SCANNER_EGRESS_ALLOWLIST,
  type ToolsNetworkDirective,
} from "#app/mcp/terraform/scannerEgress";
import { parseScannerJson } from "#app/mcp/terraform/scannerJson";
import { probeUnder, scannerSpawn } from "#app/mcp/terraform/scannerNetns";
import { type RunResult, runAsync, SUBPROCESS_TIMEOUT_MS } from "#app/mcp/terraform/subprocess";
import { assertToolchainIntegrity } from "#app/mcp/terraform/toolchainIntegrity";
import { prepareToolIsolation } from "#app/mcp/terraform/toolIsolation";
import { runTreeToolSandboxed, treeToolRefusal, treeToolRoute } from "#app/mcp/terraform/treeTools";

// --- infracost (cost lens) ------------------------------------------------

export interface CostBreakdown {
  /** total estimated monthly cost, or null when no resources are priced. */
  totalMonthlyCost: number | null;
  currency: string;
}

/**
 * Parse `infracost breakdown --format json`. The top-level `totalMonthlyCost`
 * is a decimal string (absent / null when a project has no priced resources);
 * `currency` defaults to USD. A missing/unparseable cost becomes null so the
 * caller reports "unpriced" rather than a misleading $0.00.
 */
export function parseInfracostBreakdown(stdout: string): CostBreakdown {
  const parsed = parseScannerJson(InfracostBreakdownOutput, stdout, "infracost");
  const raw = parsed.totalMonthlyCost;
  const num = typeof raw === "number" ? raw : raw != null ? Number.parseFloat(raw) : Number.NaN;
  return {
    totalMonthlyCost: Number.isFinite(num) ? num : null,
    currency: parsed.currency || "USD",
  };
}

const InfracostBreakdownOutput = type({
  "totalMonthlyCost?": "string | number | null",
  "currency?": "string",
});

export interface ResourceCost {
  name: string;
  monthlyCost: number;
}

/**
 * Parse the per-resource monthly costs from `infracost breakdown --format json`
 * (`projects[].breakdown.resources[]`), so a cost increase can be attributed to
 * the specific resources that drove it instead of just a total. Skips unpriced
 * (null/zero) resources; returns them sorted most-expensive first. Pure.
 */
export function parseInfracostResources(stdout: string): ResourceCost[] {
  let parsed: typeof InfracostResourcesOutput.infer;
  try {
    parsed = parseScannerJson(InfracostResourcesOutput, stdout, "infracost");
  } catch {
    return [];
  }
  const out: ResourceCost[] = [];
  for (const project of parsed.projects ?? []) {
    for (const r of project.breakdown?.resources ?? []) {
      const raw = r.monthlyCost;
      const cost =
        typeof raw === "number" ? raw : raw != null ? Number.parseFloat(raw) : Number.NaN;
      if (Number.isFinite(cost) && cost > 0 && r.name) {
        out.push({ name: r.name, monthlyCost: Math.round(cost * 100) / 100 });
      }
    }
  }
  return out.sort((a, b) => b.monthlyCost - a.monthlyCost);
}

const InfracostResourcesOutput = type({
  "projects?": type({
    "breakdown?": {
      "resources?": type({
        "name?": "string",
        "monthlyCost?": "string | number | null",
      }).array(),
    },
  }).array(),
});

export interface CostDelta {
  currency: string;
  baselineMonthly: number | null;
  currentMonthly: number | null;
  /** current − baseline, rounded to cents; null when either side is unknown. */
  deltaMonthly: number | null;
  direction: CostDirection;
}

/** Pure cost-delta computation: current (post-fix) vs the base-branch baseline. */
export function computeCostDelta(
  baseline: CostBreakdown | null,
  current: CostBreakdown,
): CostDelta {
  const currency = current.currency || baseline?.currency || "USD";
  const baselineMonthly = baseline?.totalMonthlyCost ?? null;
  const currentMonthly = current.totalMonthlyCost;
  if (baselineMonthly === null || currentMonthly === null) {
    return { currency, baselineMonthly, currentMonthly, deltaMonthly: null, direction: "unknown" };
  }
  const deltaMonthly = Math.round((currentMonthly - baselineMonthly) * 100) / 100;
  const direction = deltaMonthly > 0 ? "increase" : deltaMonthly < 0 ? "decrease" : "no-change";
  return { currency, baselineMonthly, currentMonthly, deltaMonthly, direction };
}

export interface CostEscalation {
  /** true when the monthly increase meets/exceeds the operator's threshold. */
  escalate: boolean;
  reason?: string;
}

/**
 * decide whether a cost increase is large enough to escalate the PR
 * to human review (`needs-human`). Compares the monthly delta against the
 * operator's `cost_increase_block_usd` threshold. No threshold set, an unknown
 * delta, or a decrease/no-change ⇒ no escalation. Pure + deterministic so the
 * decision is auditable, not a model judgement.
 */
export function classifyCostEscalation(
  deltaMonthly: number | null,
  thresholdUsd: number | undefined,
): CostEscalation {
  if (thresholdUsd === undefined || deltaMonthly === null || deltaMonthly <= 0) {
    return { escalate: false };
  }
  if (deltaMonthly >= thresholdUsd) {
    return {
      escalate: true,
      reason: `the fix raises monthly cost by ${deltaMonthly}, at or above the ${thresholdUsd} escalation threshold`,
    };
  }
  return { escalate: false };
}

const INFRACOST_BREAKDOWN_ARGS = ["breakdown", "--path", ".", "--format", "json", "--no-color"];

/**
 * Run `infracost breakdown` on `scanCwd`. It evaluates the tree (parses its HCL, fetches the modules it
 * names) while holding the Infracost API key, so on a runner that can sandbox it runs where the agent's
 * shell runs, with the key in its own environment alone, a home and PATH that are its own and a git that
 * reads no configuration (a `~/.gitconfig` or `~/.config` the agent wrote is never read), and a route to the pricing API host and nothing
 * else (an operator's `tools_network: allow=` host is added, as it is for every denied tool). A
 * self-hosted pricing endpoint is not read from the environment, so it is not admitted. Where CI has no
 * sandbox and an agent can write the tree it is NOT run, and the result says so (`refused`), never on the
 * host. Outside that, it runs on the host under the same env-level egress overlay the other scanners get.
 */
export async function runInfracostBreakdown(
  scanCwd: string,
  key: string,
  network?: ToolsNetworkDirective,
): Promise<RunResult> {
  const route = treeToolRoute();
  if (route === "refused") {
    return {
      status: -1,
      stdout: "",
      stderr: treeToolRefusal("infracost"),
      missing: false,
      refused: true,
    };
  }
  // Same supply-chain posture as trivy/tflint/checkov: probe the version and
  // refuse a denylisted build BEFORE handing the binary a credential. There is
  // no infracost advisory today, so this is a no-op gate — but it records the
  // observed version for evidence provenance, and a future advisory needs only
  // a denylist row (the stated rationale for probing checkov). The probe never
  // sees the key.
  const overlay = egressEnvFor("infracost", network);
  assertToolchainIntegrity("infracost", scanCwd, probeUnder("infracost", overlay));
  const env = { INFRACOST_API_KEY: key };
  if (route === "sandbox") {
    // the key is in its environment, so it gets a home and a PATH of its own (toolIsolation.ts):
    // what the agent planted in the shell's home or on a PATH entry it can write never runs with it
    const prepared = prepareToolIsolation("infracost");
    if ("result" in prepared) return prepared.result;
    try {
      return await runTreeToolSandboxed(
        "infracost",
        INFRACOST_BREAKDOWN_ARGS,
        scanCwd,
        env,
        "shell",
        SUBPROCESS_TIMEOUT_MS,
        undefined,
        [...(SCANNER_EGRESS_ALLOWLIST.infracost ?? []), ...(network?.extraAllowedHosts ?? [])],
        prepared.isolation,
      );
    } finally {
      prepared.isolation.dispose();
    }
  }
  // it fetches pricing, so it has a route: never inside a namespace of its own
  const scan = scannerSpawn("infracost", INFRACOST_BREAKDOWN_ARGS, overlay, true);
  return runAsync(scan.cmd, scan.args, scanCwd, { ...overlay, ...env });
}

/**
 * Cost of the base-branch version of the same Terraform, computed in a detached
 * git worktree so the current (fixed) checkout is never disturbed. Best-effort:
 * any failure (no base ref, worktree add fails, infracost errors) returns null
 * and the caller falls back to reporting current cost only.
 */
export async function infracostBaseline(
  cwd: string,
  key: string,
  tmpdir: string,
  network?: ToolsNetworkDirective,
): Promise<CostBreakdown | null> {
  const baseRef = resolveBaseRef(cwd);
  if (!baseRef) return null;
  const worktree = await checkOutDetached({
    cwd,
    ref: baseRef,
    tmp: tmpdir,
    label: "infracost-base",
  });
  if (!worktree) return null;
  try {
    const r = await runInfracostBreakdown(worktree.cwd, key, network);
    if (r.missing || r.status !== 0) return null;
    return parseInfracostBreakdown(r.stdout);
  } catch {
    return null;
  } finally {
    worktree.close();
  }
}
