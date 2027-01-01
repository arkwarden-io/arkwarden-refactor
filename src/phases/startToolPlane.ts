import { readFile } from "node:fs/promises";
import { errorMessage } from "@arkwarden/core/errors";
import { onExitSignal } from "@arkwarden/sandbox/exitHandler";
import { prepareHarnessSeal } from "@arkwarden/sandbox/seal";
import { CLAUDE_HARNESS_ROOT_FILES } from "#app/agents/claudePretoolGate";
import type { Agent } from "#app/agents/shared";
import { refreshWritePolicy, seedWritePolicy } from "#app/agents/writePolicy";
import { findDanglingPromptToolRefs, formatMcpToolRef } from "#app/external";
import { assertRunStartsFromBase } from "#app/mcp/baseBranch";
import { startInstallation } from "#app/mcp/dependencies";
import { isGuardedModeName } from "#app/mcp/guardrails/paths";
import { collectModuleContracts, renderApprovedModules } from "#app/mcp/moduleContracts";
import { orchestratorToolNames, subagentDeniedToolNames, type ToolContext } from "#app/mcp/server";
import { computeModes, NON_COMMITTING_MODES } from "#app/modes";
import { mergeRemediationModeInstructions, mergeReviewModeInstructions } from "#app/reviewQuality";
import { noteReadThirdPartyText, registryHosts } from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import { emitActivity } from "#app/utils/cloud/activityFeed";
import type { RunContextData } from "#app/utils/cloud/runContextData";
import { saveRunTerminalState } from "#app/utils/cloud/runTerminalStatus";
import { type ResolvedPayload, resolveOutputSchema } from "#app/utils/config/payload";
import { createOctokit } from "#app/utils/github/github";
import {
  expandOrgSources,
  githubOrgModuleDeps,
  readCatalogueGitHcl,
} from "#app/utils/github/orgModules";
import {
  fetchPreviousSnapshot,
  persistSummary,
  seedSummaryFile,
} from "#app/utils/github/prSummary";
import { getGitHubInstallationToken, type TokenRef } from "#app/utils/github/token";
import { runnerEnv } from "#app/utils/processEnv";
import { type ResolvedInstructions, resolveInstructions } from "#app/utils/prompt/instructions";
import {
  describeSetupFailure,
  executeLifecycleHook,
  type LifecycleHookResult,
} from "#app/utils/run/lifecycle";
import { logRunStartup } from "#app/utils/run/runStartupLog";
import { relinkCopiedShims } from "#app/utils/setup/nodeShims";
import {
  ensurePackageManager,
  packageManagerBinDir,
  resolvePackageManagerSpec,
} from "#app/utils/setup/packageManager";
import { setupGit } from "#app/utils/setup/setup";

/**
 * Phase 3 of the run — stand up the tool plane the agent talks to.
 *
 * Split into TWO functions on purpose, either side of the one statement this
 * phase does not own: `main()`'s `await using mcpHttpServer`. A disposable
 * acquired inside a phase would be disposed on return — the same constraint
 * that shaped `prepareRuntime` around `tokenRef` — so {@link buildToolContext}
 * ends with a context whose server fields are still blank, `main()` boots the
 * server and fills them, and {@link armToolPlane} does everything that needs
 * the server to exist. The ordering between the halves is therefore enforced
 * by the data: `armToolPlane` reads `toolContext.mcpServerUrl` off the object
 * the first half returned.
 */

/** Whether the run may write Terraform: a run pinned to a review, plan or gate mode never does. */
function writesTerraform(payload: ResolvedPayload): boolean {
  return !(payload.mode && NON_COMMITTING_MODES.has(payload.mode));
}

/** The APPROVED MODULES prompt section, or "" when there is nothing to show. Never throws. */
async function approvedModulesSection(ctx: ToolContext): Promise<string> {
  const { payload, toolState } = ctx;
  if (!writesTerraform(payload)) return "";
  try {
    toolState.moduleContracts ??= new Map();
    const found = await collectModuleContracts({
      cwd: payload.cwd ?? process.cwd(),
      catalogue: payload.moduleCatalogue,
      orgModuleHcl: toolState.orgModuleHcl,
      auth: { allowedHosts: registryHosts(payload.registryHost), token: payload.registryToken },
      releasePolicy: payload.releasePolicy,
      // a run that read third-party text saves no PR summary, so one that keeps a summary is
      // shown such modules by name only
      includeRemote: !toolState.summaryFilePath,
      cache: toolState.moduleContracts,
    });
    const block = renderApprovedModules(found, (tool) => formatMcpToolRef(ctx.agentId, tool));
    if (block.remote) noteReadThirdPartyText(toolState, "module interfaces (approved modules)");
    if (block.count > 0) log.info(`» approved modules: ${block.count} shown with their inputs`);
    return block.text;
  } catch (error) {
    log.warning(`» approved modules left out of the prompt (${errorMessage(error)})`);
    return "";
  }
}

type Timer = { checkpoint: (label: string) => void };

export type BuiltToolContext = {
  toolContext: ToolContext;
  outputSchema: Record<string, unknown> | undefined;
  /** The setup lifecycle hook's outcome — {@link armToolPlane} folds a failure
   *  into the prompt so the agent knows the env may be incomplete. */
  setupHook: LifecycleHookResult;
};

export async function buildToolContext(params: {
  payload: ResolvedPayload;
  runContext: RunContextData;
  toolState: ToolState;
  tokenRef: TokenRef;
  octokit: ToolContext["octokit"];
  agent: Agent;
  resolvedModel: string | undefined;
  runId: ToolContext["runId"];
  tmpdir: string;
  timer: Timer;
  /**
   * Called with the context the MOMENT it is constructed, before anything after
   * it can throw. `main()`'s catch/finally emit the failure trail and persist
   * partial artifacts through its `toolContext` variable — and a return value
   * cannot carry the context out of a call that never returned, which is the
   * same lesson `RunTeardownHandles` records for phase 4.
   */
  publish: (ctx: ToolContext) => void;
}): Promise<BuiltToolContext> {
  const { payload, runContext, toolState, tokenRef, octokit, agent, resolvedModel, timer } = params;

  // the harness's script and settings files exist, empty, before the first sandboxed command
  // (the post-checkout script, the setup hook, the background install), so each of those
  // launches seals them and none can plant or link a file at the name first
  if (agent.name === "claude") prepareHarnessSeal(params.tmpdir, CLAUDE_HARNESS_ROOT_FILES);
  // the write-time policy file too, for both agents: later published in place (see refreshWritePolicy)
  seedWritePolicy(params.tmpdir);

  // a runner whose npm/npx/corepack are copies: every later start by name (the hooks,
  // the install, the agent's shell) needs the link first on PATH
  const relinked = relinkCopiedShims(packageManagerBinDir(params.tmpdir));
  if (relinked.length > 0) {
    log.info(
      `» ${relinked.join(", ")} on PATH are copies that cannot load, linked to their scripts`,
    );
  }

  await setupGit({
    gitToken: tokenRef.gitToken,
    owner: runContext.repo.owner,
    name: runContext.repo.name,
    octokit,
    toolState,
    shell: payload.shell,
    postCheckoutScript: runContext.repoSettings.postCheckoutScript,
  });
  timer.checkpoint("git");
  // a refresh works on the branches of pull requests that are already open
  if (isGuardedModeName(payload.mode) && payload.mode !== "RefreshRemediation") {
    await assertRunStartsFromBase({ payload, repo: runContext.repo, toolState, octokit });
  }

  // Resolve any `org:<name>` catalogue entry into the org's pinned module repos
  // — here, because this is the last point that has both the payload and a
  // GitHub client. The detectors that read `moduleCatalogue` take a
  // `LocalToolContext`, which carries no octokit by construction, so an
  // expansion done any later would have to give one of those tools a network
  // dependency it is specifically designed not to have. The modules' interfaces
  // are read here for the same reason, and handed over on `toolState`.
  const orgModuleHcl = new Map<string, string>();
  payload.moduleCatalogue = await expandOrgSources(
    payload.moduleCatalogue,
    githubOrgModuleDeps(octokit),
    orgModuleHcl,
  );
  if (writesTerraform(payload)) {
    // the token given for fetching modules reads the ones the run's own token cannot see
    const clients = [octokit];
    if (payload.moduleFetchToken) clients.push(createOctokit(payload.moduleFetchToken));
    await readCatalogueGitHcl(
      payload.moduleCatalogue,
      clients.map(githubOrgModuleDeps),
      orgModuleHcl,
      new URL(runnerEnv.GITHUB_SERVER_URL || "https://github.com").host,
    );
  }
  if (orgModuleHcl.size > 0) toolState.orgModuleHcl = orgModuleHcl;

  // pin the project's package manager via corepack BEFORE the setup hook
  // runs. without this, a customer setup script like `npm i -g pnpm &&
  // pnpm install` installs whatever pnpm is "latest" today and writes
  // unrelated lockfile drift (e.g. the `packageManagerDependencies`
  // block pnpm 11.3 added) into our commit — see #844. resolution
  // honors pnpm 11+ precedence (`devEngines.packageManager` over
  // `packageManager`); failure is non-fatal — we fall back to whatever
  // is on PATH with a warning. the shim lands in a private bin dir
  // (prepended to PATH), not the node bin dir, so a setup `npm i -g pnpm`
  // can't collide with it.
  const pmSpec = await resolvePackageManagerSpec(process.cwd());
  if (pmSpec) {
    await ensurePackageManager({ spec: pmSpec, binDir: packageManagerBinDir(params.tmpdir) });
  }
  timer.checkpoint("packageManager");

  // execute the setup lifecycle hook (runs once at initialization). best-effort:
  // a failure no longer aborts the run — we warn the operator and surface it to
  // the agent via the SETUP HOOK FAILED banner so it can verify the env and adapt.
  const setupHook = await executeLifecycleHook({
    event: "setup",
    script: runContext.repoSettings.setupScript,
    shell: payload.shell,
    normalizeWorkingTreeAfter: true,
  });
  if (setupHook.warning) {
    log.warning(setupHook.warning);
  }
  timer.checkpoint("lifecycleHooks::setup");

  const agentId = agent.name;
  const modes = [...computeModes(agentId), ...runContext.repoSettings.modes];

  const outputSchema = resolveOutputSchema();

  // mcpServerUrl and tmpdir are set after server starts
  const toolContext: ToolContext = {
    agentId,
    repo: runContext.repo,
    payload,
    octokit,
    // a getter (not the static mint-time value) so raw-token consumers that
    // bypass octokit's refresh hook — issue/PR comment GETs, prSummary,
    // selectMode, install — pick up a mid-run re-minted MCP token. see #891.
    get githubInstallationToken() {
      return getGitHubInstallationToken();
    },
    // live getter, same reason as githubInstallationToken above: after a
    // mid-run git-token re-mint the old token is revoked, so push/tags/delete/
    // fetch tools reading ctx.gitToken must see the current one, never a
    // stale snapshot captured at ctx-construction time. see #964.
    get gitToken() {
      return tokenRef.gitToken;
    },
    refreshGitToken: tokenRef.refreshGitToken,
    apiToken: runContext.apiToken,
    modes,
    postCheckoutScript: runContext.repoSettings.postCheckoutScript,
    prepushScript: runContext.repoSettings.prepushScript,
    prApproveEnabled: payload.prApproveEnabled,
    // workflow-file review policy / FP precedents compose with the
    // backend-provided per-mode instructions (both owner-controlled). The two
    // mergers stack — review instructions onto the Review key, then the
    // remediation/refactor addenda onto their mode keys — so all four
    // instruction inputs land additively; no engine-owned prompt is replaced.
    modeInstructions: mergeRemediationModeInstructions(
      mergeReviewModeInstructions(runContext.repoSettings.modeInstructions, {
        reviewInstructions: payload.reviewInstructions,
        fpFilteringInstructions: payload.fpFilteringInstructions,
      }),
      {
        remediationInstructions: payload.remediationInstructions,
        refactorInstructions: payload.refactorInstructions,
      },
    ),
    toolState,
    runId: params.runId,
    mcpServerUrl: "",
    mcpServerToken: "",
    tmpdir: params.tmpdir,
    oss: runContext.oss,
    plan: runContext.plan,
    resolvedModel,
  };
  params.publish(toolContext);
  // Hand the `post:` hook what it needs to close the activity trail if this
  // process never gets to. Written HERE — as early as the credential and repo
  // are both known — because the runs it exists for are exactly the ones that
  // die partway: a cancellation or an OOM never reaches a later save.
  saveRunTerminalState(toolContext);

  return { toolContext, outputSchema, setupHook };
}

export type ArmedToolPlane = {
  subagentDeniedTools: string[];
  instructions: ResolvedInstructions;
};

/** The second half of the phase: everything that needs the MCP server to be
 *  live — `toolContext.mcpServerUrl` is already filled in by `main()`. */
export async function armToolPlane(params: {
  built: BuiltToolContext;
  payload: ResolvedPayload;
  runContext: RunContextData;
  toolState: ToolState;
  agent: Agent;
  resolvedModel: string | undefined;
  tmpdir: string;
  timer: Timer;
}): Promise<ArmedToolPlane> {
  const { payload, runContext, toolState, agent, resolvedModel, timer } = params;
  const { toolContext, outputSchema, setupHook } = params.built;

  // derive the subagent deny set from the same tool registry the server just
  // registered (each tool's `mutates` flag), to embed into the agent's gate.
  const subagentDeniedTools = subagentDeniedToolNames(toolContext, outputSchema);

  // a pinned run is in its mode from the start, so the write-time policy the
  // agent gates read is published now rather than at a `select_mode` call the
  // agent is only asked, not forced, to make first.
  if (payload.mode) refreshWritePolicy(toolContext);

  // seed the rolling PR summary tmpfile when the dispatcher requested it.
  // gated on event being a PR — issue/workflow_dispatch runs have no
  // summarySnapshot to maintain. file path is exposed to the agent via
  // the select_mode response addendum (src/mcp/selectMode.ts).
  if (payload.generateSummary && payload.event.is_pr && payload.event.issue_number) {
    const previousSnapshot = await fetchPreviousSnapshot(toolContext, payload.event.issue_number);
    const filePath = await seedSummaryFile({ tmpdir: params.tmpdir, previousSnapshot });
    toolState.summaryFilePath = filePath;
    // capture the exact bytes the agent will see at startup. used by
    // the post-run retry loop to detect the agent forgetting to edit
    // the file (byte-identical to seed → nudge once via resume turn)
    // and by persistSummary to skip the DB write when nothing changed.
    try {
      toolState.summarySeed = await readFile(filePath, "utf8");
    } catch {
      // intentionally empty — summarySeed stays undefined
    }
    log.info(
      `» summary snapshot seeded at ${filePath} (previous=${previousSnapshot ? "yes" : "no"})`,
    );
    // on SIGINT/SIGTERM we still want to persist whatever the agent has
    // written so far. handler is best-effort: any failure inside is
    // swallowed by Promise.allSettled in exitHandler.ts, and the
    // summaryPersistAttempted guard prevents double-execution if the
    // signal arrives after the normal path already persisted. capture a
    // narrowed reference so the closure doesn't depend on the outer
    // `toolContext` variable being defined later.
    const ctxForExit = toolContext;
    onExitSignal(() => persistSummary(ctxForExit));
  }

  startInstallation(toolContext);

  logRunStartup({ payload, resolvedModel, agentName: agent.name });

  // ACT-1 — the first line of the dashboard's live trail. Emitted here, after
  // the run token is resolved and before the agent starts, so a run that dies
  // inside the agent still shows as HAVING STARTED rather than never existing.
  emitActivity(toolContext, {
    phase: "queued",
    message: `${agent.name} starting${resolvedModel ? ` on ${resolvedModel}` : ""}`,
  });

  const approvedModules = await approvedModulesSection(toolContext);
  const instructions = resolveInstructions({
    payload,
    repo: runContext.repo,
    modes: toolContext.modes,
    agentId: toolContext.agentId,
    outputSchema,
    setupHookFailure: describeSetupFailure(setupHook.failure),
    ...(approvedModules ? { approvedModules } : {}),
  });
  // the prompt and the tool registry are decided in different files off
  // overlapping conditions; this is what stops them disagreeing silently.
  // WARNS, never throws: the prompt embeds customer-authored text (repo
  // instructions, an issue body), so a customer who merely writes a prefixed
  // token controls this predicate — throwing would let them fail every run on
  // their own repo (upstream #1236).
  const danglingToolRefs = findDanglingPromptToolRefs({
    agentId: toolContext.agentId,
    prompt: instructions.full,
    toolNames: orchestratorToolNames(toolContext, outputSchema),
  });
  if (danglingToolRefs.length > 0) {
    log.warning(
      `» prompt advertises ${danglingToolRefs.length} tool(s) the MCP server did not register: ${danglingToolRefs.join(", ")}`,
    );
  }
  const logParts = [
    instructions.eventInstructions
      ? `EVENT-LEVEL INSTRUCTIONS:\n${instructions.eventInstructions}`
      : null,
    instructions.user ? `USER REQUEST:\n${instructions.user}` : null,
    instructions.event,
  ].filter(Boolean);
  log.box(logParts.join("\n\n---\n\n"), {
    title: "Instructions",
  });
  log.group("View full prompt", () => {
    // a private module's interface does not belong in a log more people can read than the module
    log.info(
      instructions.approvedModules
        ? instructions.full.replace(
            instructions.approvedModules,
            () => "[APPROVED MODULES: not logged]",
          )
        : instructions.full,
    );
  });

  // with `shell: enabled` the install runs lifecycle scripts, which can rewrite
  // tracked files, and prep restores whatever it dirtied once it ends. Beside a
  // running agent that restore also reverts the agent's own uncommitted edits, so
  // in this mode the agent does not start until the install has finished. Every
  // other mode runs no lifecycle scripts, restores nothing, and keeps the install
  // in the background.
  const awaitInstallBeforeAgent =
    payload.shell === "enabled" && toolState.dependencyInstallation?.promise !== undefined;
  if (awaitInstallBeforeAgent) {
    log.info("» shell is enabled — awaiting dependency installation before agent start");
    await toolState.dependencyInstallation?.promise?.catch(() => {});
    timer.checkpoint("awaitDepsForShell");
  }

  return { subagentDeniedTools, instructions };
}
