/**
 * `arkwarden-refactor mcp` — the LOCAL stdio MCP server.
 *
 * Exposes arkwarden's read-only Terraform intelligence (scan, validate, verify,
 * plan, currency, modules, provider schema, roots) to MCP clients — Claude Code,
 * Cursor, Windsurf — over stdio, scoped to a working directory.
 *
 * Security boundary: this surface must stay GITHUB-FREE and WRITE-FREE. It is
 * built from `LocalToolContext` (no octokit, no tokens, no event payload), so a
 * tool that pushes, comments, or opens PRs cannot even type-check here. The
 * one file-writing exception is `terraform_emit_sarif`, which writes a report
 * the USER asked for into the workspace — not repo state.
 *
 * stdout discipline: stdout is the JSON-RPC channel. The caller MUST call
 * `setLogSink("stderr")` before `startLocalMcpServer` (the `mcp` CLI command
 * does) so tool diagnostics land on stderr.
 */

import { FastMCP, type Tool } from "fastmcp";
import { PRODUCT_SLUG } from "#app/brand";
import { arkwardenMcpName } from "#app/external";
import { buildLocalContext, type LocalMcpOptions } from "#app/mcp/buildLocalContext";
import type { LocalToolContext } from "#app/mcp/localContext";
import { ModuleExtractionCandidatesTool } from "#app/mcp/moduleExtraction";
import { TerraformModuleTestsTool } from "#app/mcp/moduleTests";
import {
  ConsolidationCandidatesTool,
  DetectPlanDriftTool,
  InfracostDiffTool,
  IngestExternalFindingsTool,
  ListModulesTool,
  NormalizationCandidatesTool,
  ReadFindingsTool,
  TerraformAdviseTool,
  TerraformAssessTool,
  TerraformEmitCostTool,
  TerraformEmitEvidenceTool,
  TerraformEmitOscalTool,
  TerraformEmitSarifTool,
  TerraformEmitVexTool,
  TerraformEquivalenceCheckTool,
  TerraformFixMemoryTool,
  TerraformFoldForEachTool,
  TerraformGenerateMovedTool,
  TerraformModuleDocsTool,
  TerraformModuleGraphTool,
  TerraformModuleInterfaceTool,
  TerraformModuleLookupTool,
  TerraformModuleSearchTool,
  TerraformPlanTool,
  TerraformProviderSchemaTool,
  TerraformProviderUpgradeTool,
  TerraformQueryInventoryTool,
  TerraformRootsTool,
  TerraformScanTool,
  TerraformStandardsReportTool,
  TerraformTagTool,
  TerraformValidateTool,
  TerraformVerifyRemediationTool,
  TerraformVersionCurrencyTool,
} from "#app/mcp/terraform/tools";
import { configureTerraformSandbox } from "#app/scan/index";
import { log } from "#app/utils/cli";
import { actionEnv } from "#app/utils/processEnv";
import { setTranscriptNamed } from "#app/utils/transcriptDetail";

/**
 * The local tool set. Append-only review rule: anything added here must be
 * read-only w.r.t. the repo and runnable without GitHub context — the
 * `localServer.test.ts` snapshot exists to make additions deliberate.
 */
export function buildLocalTools(ctx: LocalToolContext): Tool<any, any>[] {
  return [
    TerraformScanTool(ctx),
    TerraformAssessTool(ctx),
    TerraformValidateTool(ctx),
    TerraformVerifyRemediationTool(ctx),
    TerraformFixMemoryTool(ctx),
    TerraformAdviseTool(ctx),
    TerraformPlanTool(ctx),
    TerraformProviderUpgradeTool(ctx),
    TerraformStandardsReportTool(ctx),
    TerraformTagTool(ctx),
    TerraformVersionCurrencyTool(ctx),
    TerraformModuleLookupTool(ctx),
    TerraformModuleSearchTool(ctx),
    InfracostDiffTool(ctx),
    ReadFindingsTool(ctx),
    IngestExternalFindingsTool(ctx),
    DetectPlanDriftTool(ctx),
    TerraformEmitSarifTool(ctx),
    TerraformEmitEvidenceTool(ctx),
    TerraformEmitOscalTool(ctx),
    TerraformEmitVexTool(ctx),
    TerraformEmitCostTool(ctx),
    ListModulesTool(ctx),
    TerraformModuleGraphTool(ctx),
    TerraformModuleInterfaceTool(ctx),
    TerraformModuleTestsTool(ctx),
    ModuleExtractionCandidatesTool(ctx),
    NormalizationCandidatesTool(ctx),
    ConsolidationCandidatesTool(ctx),
    TerraformQueryInventoryTool(ctx),
    TerraformEquivalenceCheckTool(ctx),
    TerraformFoldForEachTool(ctx),
    TerraformGenerateMovedTool(ctx),
    TerraformModuleDocsTool(ctx),
    TerraformProviderSchemaTool(ctx),
    TerraformRootsTool(ctx),
  ];
}

/** the bundled CLI version when it looks like semver (esbuild injects
 * CLI_VERSION at build time); a dev run without it reports 0.0.0. */
function cliVersion(): `${number}.${number}.${number}` {
  const raw = actionEnv.CLI_VERSION;
  if (raw !== undefined && /^\d+\.\d+\.\d+$/.test(raw)) {
    return raw as `${number}.${number}.${number}`;
  }
  return "0.0.0";
}

export async function startLocalMcpServer(
  options: LocalMcpOptions,
): Promise<{ stop: () => Promise<void> }> {
  const ctx = buildLocalContext(options);
  // a local terminal is the user's own: tool errors are logged as they are
  setTranscriptNamed(true);
  // `tools_network: terraform=open` applies to this server's Terraform as it does in the action
  configureTerraformSandbox(ctx.payload.toolsNetwork);
  const server = new FastMCP({
    name: arkwardenMcpName,
    version: cliVersion(),
    instructions:
      "Read-only Terraform best-practice intelligence for the workspace at " +
      `${options.cwd}. Start with terraform_scan (findings) or terraform_module_graph ` +
      "(structure); verify any fix you make with terraform_validate and prove cleared " +
      "concerns with terraform_verify_remediation. Use terraform_module_lookup / " +
      "terraform_module_search to read or find published registry modules (and their real " +
      "inputs/outputs) before wiring a module block. This server holds no GitHub credentials " +
      "and cannot push, comment, or open PRs. Unless it was started with --trust-tree it treats " +
      "the workspace as untrusted and runs only static scanners (no terraform init/validate/plan); " +
      "with --trust-tree, terraform_plan runs on the host with the cloud credentials in this " +
      "server's environment.",
  });
  for (const tool of buildLocalTools(ctx)) {
    server.addTool(tool);
  }
  await server.start({ transportType: "stdio" });
  log.info(`» ${PRODUCT_SLUG} mcp: stdio server ready (cwd: ${options.cwd})`);
  return {
    stop: async () => {
      await server.stop();
    },
  };
}
