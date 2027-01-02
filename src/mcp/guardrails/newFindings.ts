import { dirname } from "node:path";
import {
  changedFilesSinceRunStart,
  type GuardrailContext,
  runMode,
} from "#app/mcp/guardrails/paths";
import type { LocalToolContext } from "#app/mcp/localContext";
import { deltaVerdict, failsGate } from "#app/mcp/terraform/deltaSummary";
import {
  gateScanContext,
  trivyReadsTofuJson,
  wholeTreeWhenUnreached,
} from "#app/mcp/terraform/gateScanSession";
import {
  changedTerraformFiles,
  checkOutDetached,
  type GateScanResult,
  probedToolVersions,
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

type Context = GuardrailContext & Pick<LocalToolContext, "payload" | "tmpdir" | "toolState">;

const blocked = (reason: string) => new Error(`push/PR blocked (new finding guardrail): ${reason}`);

/**
 * The part of the tree that the scan could not read and that counts against the change. A scanner
 * that is not installed is missing from both sides and does not: Trivy and Checkov are optional in
 * these modes. The secret scan has a guardrail of its own.
 */
export function gapsThatCount(result: GateScanResult | undefined): string[] {
  return (result?.coverage?.gaps ?? []).filter(
    (gap) => !/^[\w-]+ did not run: .*not installed$/.test(gap) && !gap.startsWith("betterleaks "),
  );
}

/** whether `text` names `path`, and not only a longer path that ends with it */
function namesPath(text: string, path: string): boolean {
  for (let at = text.indexOf(path); at !== -1; at = text.indexOf(path, at + 1)) {
    if (!/[\w./-]/.test(text[at - 1] ?? " ") || text.slice(0, at).endsWith("./")) return true;
  }
  return false;
}

/**
 * The gaps of the changed tree that the run's start does not excuse. One that was there before is
 * excused, unless it can cover the change: a scanner that failed to run read none of it, a list cut
 * short ("and 3 more") may hide a changed file, and one that names a changed file, or its directory,
 * may be about the new content.
 */
export function unexcusedGaps(
  gaps: readonly string[],
  before: readonly string[],
  changed: readonly string[],
): string[] {
  const places = changed.flatMap((file) => [file, dirname(file)]).filter((path) => path !== ".");
  return gaps.filter(
    (gap) =>
      !before.includes(gap) ||
      / did not run\b| more\b/.test(gap) ||
      places.some((path) => namesPath(gap, path)),
  );
}

/**
 * Scan a clean checkout of `ref` against the run's start. The scan reads the disk and the push sends
 * the commit, so a file that git ignores, or an edit that an index flag hides, must not reach it.
 */
async function scanCommit(
  ctx: Context,
  scanners: ScanScanners,
  ref: string,
  baseSha: string,
): Promise<GateScanResult | undefined> {
  const cwd = ctx.payload.cwd ?? process.cwd();
  const tree = await checkOutDetached({ cwd, ref, tmp: ctx.tmpdir, label: "new-findings" });
  if (!tree) throw blocked("the commit could not be checked out to scan it.");
  try {
    return await scanGate(
      { ...gateScanContext(ctx), payload: { ...ctx.payload, cwd: tree.cwd } },
      wholeTreeWhenUnreached(scanners),
      { baseSha, headSha: ref },
    );
  } finally {
    tree.close();
  }
}

/**
 * Refuse to ship a change that brings in a finding the gate fails on, in the modes with no ✗→✓
 * re-scan. `terraform validate` and an equivalence proof say nothing about what a scanner says of
 * the new tree, so the commit the run started from and the one being shipped are scanned here and
 * compared. A comparison that cannot be made refuses, and so does one that could not read a part
 * of the tree that it could read before the change.
 */
export async function assertNoNewGatingFinding(
  ctx: Context,
  scanners: ScanScanners = { runScannersCached, runScanners, changedTerraformFiles },
): Promise<void> {
  const mode = runMode(ctx);
  if (!mode || !UNSCANNED_MODES.has(mode)) return;
  const changed = changedFilesSinceRunStart(ctx).filter((f) => TERRAFORM_FILE.test(f));
  if (changed.length === 0) return;
  const baseSha = ctx.toolState.initialSha;
  const headSha = gitExec(["rev-parse", "HEAD"], { log: false }).trim();
  const result = baseSha ? await scanCommit(ctx, scanners, headSha, baseSha) : undefined;
  const delta = result?.delta;
  if (!baseSha || !delta) {
    throw blocked(
      `the change could not be compared with the tree the run started from (${result?.inconclusive?.join("; ") ?? "no scan of both"}), so whether it adds a finding is unknown.`,
    );
  }
  const required = ctx.payload.requiredControls ?? [];
  if (!deltaVerdict(delta, required).pass) {
    const named = delta.introduced
      .filter((f) => failsGate(f, required))
      .slice(0, 5)
      .map((f) => f.concern.id);
    throw blocked(
      `this ${mode} change adds finding(s) that fail the gate (${named.join(", ")}). ` +
        "Rework the change so that it adds none, then push again.",
    );
  }
  const trivyRan = probedToolVersions().some((t) => t.tool === "trivy" && t.version);
  if (trivyRan && !trivyReadsTofuJson() && changed.some((f) => f.endsWith(".tofu.json"))) {
    throw blocked("the change edits a .tofu.json file, which needs Trivy 0.64 or later to scan.");
  }
  let gaps = gapsThatCount(result);
  if (gaps.length > 0) {
    // rare, so the second scan runs only now: a gap the tree already had is not the change's
    const before = gapsThatCount(await scanCommit(ctx, scanners, baseSha, baseSha));
    gaps = unexcusedGaps(gaps, before, changed);
  }
  if (gaps.length > 0) {
    throw blocked(
      `the scan could not read a part of the change, so whether it adds a finding is unknown: ${gaps.slice(0, 5).join("; ")}.`,
    );
  }
  log.info("» new finding guardrail ok (the change adds no finding the gate fails on)");
}
