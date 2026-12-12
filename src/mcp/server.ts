// this must be imported first
import "#app/mcp/arkConfig";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { errorMessage } from "@arkwarden/core/errors";
import { FastMCP } from "fastmcp";
import { type AgentId, arkwardenMcpName } from "#app/external";
import { TerraformAssessTool } from "#app/mcp/assess";
import { TerraformChangeSummaryTool } from "#app/mcp/changeSummary";
import { CheckoutPrTool } from "#app/mcp/checkout";
import { GetCheckSuiteLogsTool } from "#app/mcp/checkSuite";
import {
  CreateCommentTool,
  EditCommentTool,
  ReplyToReviewCommentTool,
  ReportProgressTool,
} from "#app/mcp/comment";
import { CommitInfoTool } from "#app/mcp/commitInfo";
import { ComplianceCrosswalkTool } from "#app/mcp/crosswalk";
import { UpsertRemediationDashboardTool } from "#app/mcp/dashboard";
import {
  AwaitDependencyInstallationTool,
  StartDependencyInstallationTool,
} from "#app/mcp/dependencies";
import {
  DeleteBranchTool,
  GitFetchTool,
  GitTool,
  PushBranchTool,
  PushTagsTool,
} from "#app/mcp/git";
import { IssueTool } from "#app/mcp/issue";
import { GetIssueCommentsTool } from "#app/mcp/issueComments";
import { GetIssueEventsTool } from "#app/mcp/issueEvents";
import { IssueInfoTool } from "#app/mcp/issueInfo";
import { AddLabelsTool } from "#app/mcp/labels";
import { ModuleExtractionCandidatesTool } from "#app/mcp/moduleExtraction";
import {
  ListModulesTool,
  TerraformModuleGraphTool,
  TerraformModuleInterfaceTool,
} from "#app/mcp/modules";
import { TerraformModuleTestsTool } from "#app/mcp/moduleTests";
import { SetOutputTool } from "#app/mcp/output";
import { PolicyCheckTool } from "#app/mcp/policy";
import { CreatePullRequestTool, UpdatePullRequestBodyTool } from "#app/mcp/pr";
import { PullRequestInfoTool } from "#app/mcp/prInfo";
import { TerraformProviderSchemaTool } from "#app/mcp/providerSchema";
import { CreatePullRequestReviewTool, StageReviewTool } from "#app/mcp/review";
import {
  GetReviewCommentsTool,
  ListPullRequestReviewsTool,
  ResolveReviewThreadTool,
} from "#app/mcp/reviewComments";
import { TerraformRootsTool } from "#app/mcp/roots";
import { SelectModeTool } from "#app/mcp/selectMode";
import { type ArkwardenTool, addTools, toolsForMode } from "#app/mcp/shared";
import { KillBackgroundTool, ShellTool, signalBackgroundGroup } from "#app/mcp/shell";
import { ClosePullRequestTool, ListRemediationPrsTool } from "#app/mcp/staleFix";
import {
  ConsolidationCandidatesTool,
  DetectPlanDriftTool,
  InfracostDiffTool,
  IngestExternalFindingsTool,
  NormalizationCandidatesTool,
  PolicyAuthorTool,
  ReadFindingsTool,
  ReviewScanDeltaTool,
  TerraformAdviseTool,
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
  TerraformModuleLookupTool,
  TerraformModuleSearchTool,
  TerraformPlanTool,
  TerraformProviderUpgradeTool,
  TerraformQueryInventoryTool,
  TerraformScanTool,
  TerraformStandardsReportTool,
  TerraformValidateTool,
  TerraformVerifyRemediationTool,
  TerraformVersionCurrencyTool,
} from "#app/mcp/terraform/tools";
import { ScaffoldTerratestTool } from "#app/mcp/terratest";
import { UploadFileTool } from "#app/mcp/upload";
import type { Mode } from "#app/modes";
import type { ToolState } from "#app/toolState";
import type { AccountPlan } from "#app/utils/cloud/runContext";
import type { RunContextData } from "#app/utils/cloud/runContextData";
import { isStandaloneRun, type ResolvedPayload } from "#app/utils/config/payload";
import type { OctokitWithPlugins } from "#app/utils/github/github";
import { actionEnv } from "#app/utils/processEnv";
import packageJson from "#package.json" with { type: "json" };

export interface ToolContext {
  agentId: AgentId;
  repo: RunContextData["repo"];
  payload: ResolvedPayload;
  octokit: OctokitWithPlugins;
  githubInstallationToken: string;
  gitToken: string;
  // single-flight git-token re-minter (pullfrog #972), or undefined when
  // re-minting isn't possible (off-CI / external GH_TOKEN). pushWithRetry calls
  // it to recover from an auth-class push 401 with a fresh installation token.
  refreshGitToken?: ((stale: string) => Promise<string>) | undefined;
  apiToken: string;
  modes: Mode[];
  postCheckoutScript: string | null;
  prepushScript: string | null;
  prApproveEnabled: boolean;
  modeInstructions: Record<string, string>;
  toolState: ToolState;
  runId: number | undefined;
  mcpServerUrl: string;
  // per-run bearer token the agent's MCP client must present (Authorization:
  // Bearer <token>) to reach this server. Closes the unauthenticated-localhost
  // side door: a co-located process on the runner (e.g. a malicious dependency
  // postinstall) that scans the loopback port range can no longer drive
  // privileged tools without the token. Minted in startMcpHttpServer; delivered
  // to each agent's MCP config out-of-band (env-expanded header for Claude,
  // OPENCODE_CONFIG_CONTENT for opencode) so it never lands in a readable file.
  mcpServerToken: string;
  tmpdir: string;
  // repo-level OSS flag + account-level billing plan. together they decide
  // whether arkwarden is paying for marginal infra — see `isInfraCovered` in
  // the server's `utils/billing.ts`. plan gating for endpoints like the
  // learnings PATCH is enforced server-side via 402, so we pass plan along
  // mostly for future use / observability.
  oss: boolean;
  plan: AccountPlan;
  // resolved upstream model specifier (e.g. "google/gemini-3.1-pro-preview").
  // undefined when the alias is unresolvable (agent auto-selects).
  // used by the schema sanitizer to detect Gemini-routed traffic.
  resolvedModel: string | undefined;
}

const mcpPortStart = 3764;
const mcpPortAttempts = 100;
const mcpHost = "127.0.0.1";
const mcpEndpoint = "/mcp";

function readEnvPort(): number | null {
  const rawPort = actionEnv.ARKWARDEN_MCP_PORT;
  if (!rawPort) return null;
  const parsed = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    throw new Error(`invalid ARKWARDEN_MCP_PORT: ${rawPort}`);
  }
  return parsed;
}

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen(port, mcpHost);
  });
}

function isAddressInUse(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return message.includes("eaddrinuse") || message.includes("address already in use");
}

type JsonSchema = Record<string, unknown>;

function buildCommonTools(ctx: ToolContext, outputSchema?: JsonSchema): ArkwardenTool[] {
  const tools: ArkwardenTool[] = [
    StartDependencyInstallationTool(ctx),
    AwaitDependencyInstallationTool(ctx),
    CreateCommentTool(ctx),
    EditCommentTool(ctx),
    ReplyToReviewCommentTool(ctx),
    IssueTool(ctx),
    IssueInfoTool(ctx),
    GetIssueCommentsTool(ctx),
    GetIssueEventsTool(ctx),
    CreatePullRequestReviewTool(ctx),
    StageReviewTool(ctx),
    PullRequestInfoTool(ctx),
    CommitInfoTool(ctx),
    CheckoutPrTool(ctx),
    TerraformChangeSummaryTool(ctx),
    GetReviewCommentsTool(ctx),
    ListPullRequestReviewsTool(ctx),
    ResolveReviewThreadTool(ctx),
    GetCheckSuiteLogsTool(ctx),
    AddLabelsTool(ctx),
    GitTool(ctx),
    GitFetchTool(ctx),
    UploadFileTool(ctx),
    // Terraform best-practice check tools (read-only). Always available so the
    // Remediate mode can scan + gate without extra perms.
    TerraformScanTool(ctx),
    TerraformAssessTool(ctx),
    // the STANDARDS report — a rendering over the frozen native rule set, and a
    // different question from TerraformAssessTool's security posture. Registered
    // here as well as in the local server because the Action run is where a
    // customer meets it first (Assess mode, step 3).
    TerraformStandardsReportTool(ctx),
    TerraformValidateTool(ctx),
    TerraformVerifyRemediationTool(ctx),
    TerraformFixMemoryTool(ctx),
    TerraformAdviseTool(ctx),
    InfracostDiffTool(ctx),
    ReadFindingsTool(ctx),
    // the customer-PR review's scan delta, computed before the agent started.
    ReviewScanDeltaTool(ctx),
    IngestExternalFindingsTool(ctx),
    DetectPlanDriftTool(ctx),
    TerraformPlanTool(ctx),
    TerraformProviderUpgradeTool(ctx),
    TerraformVersionCurrencyTool(ctx),
    TerraformModuleLookupTool(ctx),
    TerraformModuleSearchTool(ctx),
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
    ScaffoldTerratestTool(ctx),
    TerraformEmitSarifTool(ctx),
    TerraformEmitEvidenceTool(ctx),
    TerraformEmitOscalTool(ctx),
    TerraformEmitVexTool(ctx),
    TerraformEmitCostTool(ctx),
    PolicyCheckTool(ctx),
    // policy authoring: prose → reviewed Rego / .policy.hcl. Pairs with the
    // PolicyCheckTool above — author here, enforce there.
    PolicyAuthorTool(),
    ComplianceCrosswalkTool(ctx),
  ];

  const isStandalone = isStandaloneRun(ctx.payload);
  if (isStandalone || outputSchema) {
    tools.push(SetOutputTool(ctx, outputSchema));
  }

  // MCP shell with filtered env (no secrets leaked to child processes)
  if (ctx.payload.shell === "restricted") {
    tools.push(ShellTool(ctx));
    tools.push(KillBackgroundTool(ctx));
  }

  // Withhold the tools a pinned mode has no use for. No-op when the run lets the
  // agent pick its own mode, since nothing is known to withhold against yet.
  return toolsForMode(tools, ctx.payload.mode);
}

export function buildOrchestratorTools(
  ctx: ToolContext,
  outputSchema?: JsonSchema,
): ArkwardenTool[] {
  return toolsForMode(
    [
      ...buildCommonTools(ctx, outputSchema),
      ReportProgressTool(ctx),
      SelectModeTool(ctx),
      PushBranchTool(ctx),
      PushTagsTool(ctx),
      DeleteBranchTool(ctx),
      CreatePullRequestTool(ctx),
      UpdatePullRequestBodyTool(ctx),
      // stale-fix self-healing — list open remediation PRs + close a redundant
      // one. Orchestrator-only (close is a write; the sweep is an orchestrator job).
      ListRemediationPrsTool(ctx),
      ClosePullRequestTool(ctx),
      // the single per-repo Remediation Dashboard issue (open PRs / waiting
      // groups with on-demand checkboxes / suppressed). Upsert, so one issue total.
      UpsertRemediationDashboardTool(ctx),
    ],
    ctx.payload.mode,
  );
}

/**
 * The per-run subagent deny set: the canonical bare names of every registered
 * orchestrator tool marked `mutates: true`. Derived here (not from a static list)
 * so a newly-added mutating tool is fenced the moment it's tagged — there is no
 * separate list to drift. Embedded into the claude/opencode subagent gates
 * (`buildClaudePretoolGateSource` / `buildOpencodeSubagentGateSource`).
 *
 * Throws when the derived set is empty: that means the `mutates` tagging
 * regressed, and we refuse to start with the gate silently disabled rather than
 * let subagents reach state-changing tools.
 */
/**
 * Every orchestrator tool name registered for this run, mutating or not.
 *
 * Exported as the companion to {@link subagentDeniedToolNames}: the deny set alone
 * cannot tell you whether a tool is missing from it, because a tool with no
 * `mutates` flag is indistinguishable from a read-only one. Comparing the two sets
 * is what makes "a new mutating tool was added without the flag" detectable.
 */
export function orchestratorToolNames(ctx: ToolContext, outputSchema?: JsonSchema): string[] {
  return buildOrchestratorTools(ctx, outputSchema).map((t) => t.name);
}

const SHELL_TOOL_NAME = "shell";

export function subagentDeniedToolNames(ctx: ToolContext, outputSchema?: JsonSchema): string[] {
  // The shell is denied too though it carries no `mutates` flag: whether a command writes is
  // not something the gate can see, and the checkout is writable from it. A subagent reads with
  // the native read, grep and glob tools and the `git` tool, which the gate limits to its
  // read-only subcommands for a subagent (SUBAGENT_GIT_SUBCOMMANDS in agents/gateCore.ts).
  const names = buildOrchestratorTools(ctx, outputSchema)
    .filter((t) => t.mutates || t.name === SHELL_TOOL_NAME)
    .map((t) => t.name);
  if (names.length === 0) {
    throw new Error(
      "subagent deny list derived empty — no MCP tool is marked `mutates: true`. " +
        "refusing to start with the subagent gate disabled.",
    );
  }
  return names;
}

type McpStartResult = {
  server: FastMCP;
  url: string;
  port: number;
};

/**
 * Build the FastMCP `authenticate` hook that enforces the per-run bearer token.
 *
 * The streamable-HTTP transport invokes this at session creation, so a caller
 * without the token can't even open a session (let alone call a tool). On a
 * valid token it returns a truthy session object; otherwise it throws and the
 * transport rejects the connection. The token is compared with a
 * length-then-constant-time check to avoid leaking it via timing.
 */
function buildAuthenticate(token: string) {
  const expected = `Bearer ${token}`;
  return async (request: import("node:http").IncomingMessage): Promise<{ authorized: true }> => {
    const header = request.headers.authorization;
    const provided = Array.isArray(header) ? header[0] : header;
    if (!provided || !timingSafeEqualStr(provided, expected)) {
      throw new Error("Unauthorized: missing or invalid MCP bearer token");
    }
    return { authorized: true };
  };
}

/** constant-time string compare (length-guarded) so a wrong token can't be
 * recovered byte-by-byte via response timing. */
function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function tryStartMcpServer(
  ctx: ToolContext,
  tools: ArkwardenTool[],
  port: number,
  token: string,
): Promise<McpStartResult | null> {
  const server = new FastMCP({
    name: arkwardenMcpName,
    version: packageJson.version as `${number}.${number}.${number}`,
    authenticate: buildAuthenticate(token),
  });
  addTools(ctx, server, tools);

  try {
    await server.start({
      transportType: "httpStream",
      httpStream: {
        port,
        host: mcpHost,
        endpoint: mcpEndpoint,
      },
    });
    const url = `http://${mcpHost}:${port}${mcpEndpoint}`;
    return { server, url, port };
  } catch (error) {
    if (!isAddressInUse(error)) {
      throw error;
    }
    try {
      await server.stop();
    } catch {
      // ignore cleanup errors on failed start
    }
    return null;
  }
}

async function selectMcpPort(
  ctx: ToolContext,
  tools: ArkwardenTool[],
  token: string,
): Promise<McpStartResult> {
  let lastError: unknown = null;

  const requestedPort = readEnvPort();
  if (requestedPort !== null) {
    if (await isPortAvailable(requestedPort)) {
      const requestedResult = await tryStartMcpServer(ctx, tools, requestedPort, token);
      if (requestedResult) {
        return requestedResult;
      }
    }
  }

  // randomize start offset to reduce collision chance in parallel runs
  const randomOffset = Math.floor(Math.random() * 50);

  for (let offset = 0; offset < mcpPortAttempts; offset++) {
    const port = mcpPortStart + randomOffset + offset;
    try {
      if (!(await isPortAvailable(port))) {
        continue;
      }
      const result = await tryStartMcpServer(ctx, tools, port, token);
      if (result) {
        return result;
      }
    } catch (error) {
      lastError = error;
      if (!isAddressInUse(error)) {
        throw error;
      }
    }
  }

  const message = errorMessage(lastError);
  throw new Error(
    `could not find available mcp port starting at ${mcpPortStart} (last error: ${message})`,
  );
}

async function killBackgroundProcesses(toolState: ToolState): Promise<void> {
  const backgroundProcesses = toolState.backgroundProcesses;
  if (backgroundProcesses.size === 0) return;
  // one helper for both teardown and `kill_background`: under `sudo unshare` the
  // groups are root-owned, and a plain kill there only ever reported "permission
  // denied", which used to be swallowed as "already dead"
  for (const proc of backgroundProcesses.values()) signalBackgroundGroup(proc.pid, "SIGTERM");
  await sleep(200);
  for (const proc of backgroundProcesses.values()) signalBackgroundGroup(proc.pid, "SIGKILL");
  backgroundProcesses.clear();
}

type McpHttpServerOptions = {
  outputSchema?: JsonSchema | undefined;
};

/**
 * Start the MCP HTTP server.
 *
 * The returned disposer is idempotent — safe to call multiple times.
 * Callers (e.g. the inner activity-timeout handler in main.ts) may need to
 * stop the server before the `await using` block exits; a subsequent
 * automatic dispose is then a no-op.
 */
export async function startMcpHttpServer(
  ctx: ToolContext,
  options?: McpHttpServerOptions,
): Promise<{
  url: string;
  token: string;
  [Symbol.asyncDispose]: () => Promise<void>;
}> {
  // per-run bearer token. minted here (not in process.env) and returned so the
  // caller can hand it to the agent's MCP client out-of-band; see ToolContext.
  const token = randomUUID();
  const tools = buildOrchestratorTools(ctx, options?.outputSchema);
  const startResult = await selectMcpPort(ctx, tools, token);

  let disposed = false;
  return {
    url: startResult.url,
    token,
    [Symbol.asyncDispose]: async () => {
      if (disposed) return;
      disposed = true;
      await killBackgroundProcesses(ctx.toolState);
      await startResult.server.stop();
    },
  };
}
