import {
  changedFilesSinceRunStart,
  type GuardrailContext,
  runMode,
} from "#app/mcp/guardrails/paths";
import type { LocalToolContext } from "#app/mcp/localContext";
import { deltaVerdict, failsGate } from "#app/mcp/terraform/deltaSummary";
import { gateScanContext } from "#app/mcp/terraform/gateScanSession";
import {
  changedTerraformFiles,
  runScanners,
  runScannersCached,
  type ScanScanners,
  scanGate,
} from "#app/scan/index";
import { log } from "#app/utils/cli";
import { gitExec } from "#app/utils/gitExec";

/** the modes whose changes no ✗→✓ re-scan covers */
const UNSCANNED_MODES: ReadonlySet<string> = new Set([
  "UpdateDependencies",
  "ModernizeDeprecated",
  "CostOptimization",
]);
const TERRAFORM_FILE = /\.(?:tf|tofu|tfvars)(?:\.json)?$/;

/**
 * Refuse to ship a change that brings in a finding the gate fails on, in the modes with no ✗→✓
 * re-scan. `terraform validate` and an equivalence proof say nothing about what a scanner says of
 * the new tree, so the tree the run started from and the committed one are scanned here and
 * compared. A comparison that cannot be made refuses.
 */
export async function assertNoNewGatingFinding(
  ctx: GuardrailContext & Pick<LocalToolContext, "payload" | "tmpdir" | "toolState">,
  scanners: ScanScanners = { runScannersCached, runScanners, changedTerraformFiles },
): Promise<void> {
  const mode = runMode(ctx);
  if (!mode || !UNSCANNED_MODES.has(mode)) return;
  if (!changedFilesSinceRunStart(ctx).some((f) => TERRAFORM_FILE.test(f))) return;
  const baseSha = ctx.toolState.initialSha;
  const headSha = gitExec(["rev-parse", "HEAD"], { log: false }).trim();
  const result = baseSha
    ? await scanGate(gateScanContext(ctx), scanners, { baseSha, headSha })
    : undefined;
  const delta = result?.delta;
  if (!delta) {
    throw new Error(
      `push/PR blocked (new finding guardrail): the change could not be compared with the tree the run started from (${result?.inconclusive?.join("; ") ?? "no scan of both"}), so whether it adds a finding is unknown.`,
    );
  }
  const required = ctx.payload.requiredControls ?? [];
  if (!deltaVerdict(delta, required).pass) {
    const named = delta.introduced
      .filter((f) => failsGate(f, required))
      .slice(0, 5)
      .map((f) => f.concern.id);
    throw new Error(
      `push/PR blocked (new finding guardrail): this ${mode} change adds finding(s) that fail the gate (${named.join(", ")}). ` +
        "Rework the change so that it adds none, then push again.",
    );
  }
  log.info("» new finding guardrail ok (the change adds no finding the gate fails on)");
}
