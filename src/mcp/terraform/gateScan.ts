import type { LocalToolContext } from "#app/mcp/localContext";
import { walkTfFiles } from "#app/mcp/modules";
import { loadBaselineForRun, loadResolvedLedger } from "#app/mcp/terraform/baseline";
import { annotateConcerns } from "#app/mcp/terraform/concernResult";
import { lineageResolver, repoFileReader } from "#app/mcp/terraform/lineage";
import { runScannersCached } from "#app/mcp/terraform/scannerCache";
import { changedTerraformFiles } from "#app/mcp/terraform/scanners";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { inChangedFiles, type ScanScanners } from "#app/mcp/terraform/tools/scan";
import { type Concern, SEVERITY_RANK, type Severity } from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";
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
): Promise<Concern[] | undefined> {
  const cwd = ctx.payload.cwd ?? process.cwd();
  if (walkTfFiles(cwd).length === 0) return undefined;

  const outcomes = await scanners.runScannersCached(cwd, {
    selection: resolveToolSelection(ctx.payload),
    terraformEnv: resolveModuleCredentialEnv(ctx.payload, { sshKeyDir: ctx.tmpdir }),
    downloadExternalModules: undefined,
    toolsNetwork: ctx.payload.toolsNetwork,
    repeatedLiteralThreshold: ctx.payload.repeatedLiteralThreshold,
  });

  const threshold = (ctx.payload.severityThreshold as Severity | undefined) ?? "low";
  const changed =
    (ctx.payload.scanScope ?? "full") === "diff" ? scanners.changedTerraformFiles(cwd) : null;
  return annotateConcerns(
    outcomes.flatMap((o) => o.concerns),
    { cwd, minRank: SEVERITY_RANK[threshold], inScope: inChangedFiles(changed) },
  );
}

/**
 * Record the gate scan on the session. A failure leaves `gateConcerns` unset —
 * the outputs then read "not scanned", never a pass — and must not stop the run.
 */
export async function captureGateScan(
  ctx: LocalToolContext,
  scanners: ScanScanners = realScanners,
): Promise<void> {
  try {
    const concerns = await runGateScan(ctx, scanners);
    if (!concerns) return;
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
