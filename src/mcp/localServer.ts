/**
 * `infraweaver mcp` — the LOCAL stdio MCP server.
 *
 * Exposes infraweaver's read-only Terraform intelligence (scan, validate, verify,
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

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FastMCP, type Tool } from "fastmcp";
import { PRODUCT_SLUG } from "#app/brand";
import { infraweaverMcpName } from "#app/external";
import { TerraformAssessTool } from "#app/mcp/assess";
import type { LocalToolContext } from "#app/mcp/localContext";
import { ModuleExtractionCandidatesTool } from "#app/mcp/moduleExtraction";
import {
  ListModulesTool,
  TerraformModuleGraphTool,
  TerraformModuleInterfaceTool,
} from "#app/mcp/modules";
import { TerraformModuleTestsTool } from "#app/mcp/moduleTests";
import { TerraformProviderSchemaTool } from "#app/mcp/providerSchema";
import { TerraformRootsTool } from "#app/mcp/roots";
import { parseToolsNetwork } from "#app/mcp/terraform/scannerEgress";
import {
  ConsolidationCandidatesTool,
  DetectPlanDriftTool,
  InfracostDiffTool,
  IngestExternalFindingsTool,
  NormalizationCandidatesTool,
  ReadFindingsTool,
  TerraformAdviseTool,
  TerraformEmitCostTool,
  TerraformEmitEvidenceTool,
  TerraformEmitOscalTool,
  TerraformEmitSarifTool,
  TerraformEmitVexTool,
  TerraformEquivalenceCheckTool,
  TerraformFixMemoryTool,
  TerraformGenerateMovedTool,
  TerraformModuleDocsTool,
  TerraformModuleLookupTool,
  TerraformModuleSearchTool,
  TerraformPlanTool,
  TerraformProviderUpgradeTool,
  TerraformQueryInventoryTool,
  TerraformScanTool,
  TerraformStandardsReportTool,
  TerraformTagTool,
  TerraformValidateTool,
  TerraformVerifyRemediationTool,
  TerraformVersionCurrencyTool,
} from "#app/mcp/terraform/tools";
import { initToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import { parseToolSelection } from "#app/utils/prompt/toolSelection";

export interface LocalMcpOptions {
  /** absolute workspace directory the tools operate on. */
  cwd: string;
  severityThreshold?: "critical" | "high" | "medium" | "low" | "info" | undefined;
  scanScope?: "full" | "diff" | undefined;
  /** multi-language Assess scope ("auto" | "terraform" | comma list); undefined → "auto". */
  iacLanguages?: string | undefined;
  /** default remediation grouping ("file" | "rule"); undefined → "file". */
  grouping?: "file" | "rule" | undefined;
  /** newline/comma-separated approved module list (same as the action input). */
  moduleCatalogue?: string | undefined;
  /** the unified tool-selection list (same syntax as the action input). */
  toolsEnabled?: string | undefined;
  /** per-scanner egress policy (same syntax as the `tools_network` input). */
  toolsNetwork?: string | undefined;
  /** scoped token to fetch private cross-repo `git::` modules at init. */
  moduleFetchToken?: string | undefined;
  /** SSH/deploy key for `git::ssh://…` cross-repo modules (the SSH counterpart). */
  moduleFetchSshKey?: string | undefined;
  /** scoped bearer token to fetch a private Terraform REGISTRY module at init. */
  registryToken?: string | undefined;
  /** host(s) the registry token authorises (default: app.terraform.io). */
  registryHost?: string | undefined;
}

/** build the cwd-scoped context the read-only tools run against. */
export function buildLocalContext(options: LocalMcpOptions): LocalToolContext {
  return {
    payload: {
      cwd: options.cwd,
      scanScope: options.scanScope,
      iacLanguages: options.iacLanguages,
      severityThreshold: options.severityThreshold,
      grouping: options.grouping,
      autonomyThreshold: undefined,
      // the local server has no action inputs; the rule uses its own default.
      repeatedLiteralThreshold: undefined,
      varFiles: undefined,
      costIncreaseBlockUsd: undefined,
      // a local `infraweaver mcp` run has no PR/push surface, so the
      // allow_replace gate never engages — terraform_plan reports
      // blocked_destructive informationally with push_will_block: false.
      allowReplace: undefined,
      allowMajorUpgrade: undefined,
      // no PR surface, so remediation branches keep their plain names
      baseBranch: undefined,
      refactorExamples: false,
      moduleCatalogue: options.moduleCatalogue,
      toolsEnabled: parseToolSelection(options.toolsEnabled),
      // no allowed_paths input on the local server, so the one writing tool
      // (terraform_tag) is bounded by the default Terraform-file globs.
      allowedPaths: undefined,
      toolsNetwork: options.toolsNetwork ? parseToolsNetwork(options.toolsNetwork) : undefined,
      gitleaks: false,
      terratest: false,
      // a local `infraweaver mcp` user invoking terraform_module_docs has asked
      // for the README write (same rationale as the emit_sarif exception), and
      // there is no push surface here for the allow-list to gate.
      docs: true,
      terraformMcp: false,
      opentofuMcp: false,
      // read-only offer surface: terraform_fix_memory reads a committed
      // `.infraweaver.fix-library.json` so a local CLI/IDE session gets the same
      // proven priors a Cloud-connected run does. Capture (the write side) only
      // happens on the full Action run, so enabling it here is offer-only.
      fixMemory: true,
      moduleFetchToken: options.moduleFetchToken,
      moduleFetchSshKey: options.moduleFetchSshKey,
      registryToken: options.registryToken,
      registryHost: options.registryHost,
    },
    toolState: initToolState({ progressComment: undefined }),
    tmpdir: mkdtempSync(join(tmpdir(), `${PRODUCT_SLUG}-mcp-`)),
  };
}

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
    TerraformGenerateMovedTool(ctx),
    TerraformModuleDocsTool(ctx),
    TerraformProviderSchemaTool(ctx),
    TerraformRootsTool(ctx),
  ];
}

/** the bundled CLI version when it looks like semver (esbuild injects
 * CLI_VERSION at build time); a dev run without it reports 0.0.0. */
function cliVersion(): `${number}.${number}.${number}` {
  const raw = process.env.CLI_VERSION;
  if (raw !== undefined && /^\d+\.\d+\.\d+$/.test(raw)) {
    return raw as `${number}.${number}.${number}`;
  }
  return "0.0.0";
}

export async function startLocalMcpServer(
  options: LocalMcpOptions,
): Promise<{ stop: () => Promise<void> }> {
  const ctx = buildLocalContext(options);
  const server = new FastMCP({
    name: infraweaverMcpName,
    version: cliVersion(),
    instructions:
      "Read-only Terraform best-practice intelligence for the workspace at " +
      `${options.cwd}. Start with terraform_scan (findings) or terraform_module_graph ` +
      "(structure); verify any fix you make with terraform_validate and prove cleared " +
      "concerns with terraform_verify_remediation. Use terraform_module_lookup / " +
      "terraform_module_search to read or find published registry modules (and their real " +
      "inputs/outputs) before wiring a module block. This server never holds cloud or " +
      "GitHub credentials and cannot push, comment, or open PRs.",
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
