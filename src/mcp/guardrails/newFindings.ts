import {
  changedFilesSinceRunStart,
  type GuardrailContext,
  runMode,
} from "#app/mcp/guardrails/paths";
import type { LocalToolContext } from "#app/mcp/localContext";
import { deltaVerdict, failsGate } from "#app/mcp/terraform/deltaSummary";
import { CONFIG_NAMES } from "#app/mcp/terraform/fixSuppressions";
import { gateScanContext, wholeTreeWhenUnreached } from "#app/mcp/terraform/gateScanSession";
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

/** modules an earlier `terraform init` downloaded are not the commit's sources */
const DOWNLOADED = /(?:^|\/)\.terraform\//;

/** whether the scan reads this file: Terraform it judges, or a config that can silence a scanner */
function scanReads(path: string): boolean {
  if (DOWNLOADED.test(path)) return false;
  return TERRAFORM_FILE.test(path) || CONFIG_NAMES.includes(path.split("/").at(-1) ?? "");
}

/**
 * Refuse when a file the scan reads is not the committed one: the scan reads the disk, the push
 * sends the commit. Ignored files count, since Terraform and the scanners read them, and so do
 * tracked files whose index flags (skip-worktree, assume-unchanged) hide an edit from `git diff`.
 */
function assertScannedFilesCommitted(): void {
  const list = (...args: string[]) => gitExec(args, { log: false }).split("\0").filter(Boolean);
  const hidden = list("ls-files", "-v", "-z")
    .filter((entry) => /^[a-zS] /.test(entry))
    .map((entry) => entry.slice(2));
  const open = [
    ...new Set([
      ...list("diff", "--name-only", "--no-renames", "-z", "HEAD"),
      ...list("ls-files", "--others", "-z"),
      ...hidden,
    ]),
  ].filter(scanReads);
  if (open.length > 0) {
    throw new Error(
      `push/PR blocked (new finding guardrail): ${open.length} file(s) the scan reads are not the committed ones (${open.slice(0, 5).join(", ")}). Commit or remove them, then push again.`,
    );
  }
}

/**
 * Refuse to ship a change that brings in a finding the gate fails on, in the modes with no ✗→✓
 * re-scan. `terraform validate` and an equivalence proof say nothing about what a scanner says of
 * the new tree, so the tree the run started from and the committed one are scanned here and
 * compared. A comparison that cannot be made refuses. A scanner that is not installed is missing
 * from both sides and does not: Trivy and Checkov are optional in these modes.
 */
export async function assertNoNewGatingFinding(
  ctx: GuardrailContext & Pick<LocalToolContext, "payload" | "tmpdir" | "toolState">,
  scanners: ScanScanners = { runScannersCached, runScanners, changedTerraformFiles },
): Promise<void> {
  const mode = runMode(ctx);
  if (!mode || !UNSCANNED_MODES.has(mode)) return;
  if (!changedFilesSinceRunStart(ctx).some((f) => TERRAFORM_FILE.test(f))) return;
  assertScannedFilesCommitted();
  const baseSha = ctx.toolState.initialSha;
  const headSha = gitExec(["rev-parse", "HEAD"], { log: false }).trim();
  const result = baseSha
    ? await scanGate(gateScanContext(ctx), wholeTreeWhenUnreached(scanners), { baseSha, headSha })
    : undefined;
  assertScannedFilesCommitted();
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
