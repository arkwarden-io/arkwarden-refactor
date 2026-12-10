import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage } from "@arkwarden/core/errors";
import { onExitSignal } from "@arkwarden/sandbox/exitHandler";
import { CLAUDE_HARNESS_ROOT_FILES } from "#app/agents/claudePretoolGate";
import type { Agent } from "#app/agents/shared";
import { refreshWritePolicy, seedWritePolicy } from "#app/agents/writePolicy";
import { findDanglingPromptToolRefs } from "#app/external";
import { startInstallation } from "#app/mcp/dependencies";
import { prepareHarnessSeal } from "#app/mcp/sandboxSeal";
import { orchestratorToolNames, subagentDeniedToolNames, type ToolContext } from "#app/mcp/server";
import { untrustedTreeReason } from "#app/mcp/terraform/treeTrust";
import { computeModes } from "#app/modes";
import { mergeRemediationModeInstructions, mergeReviewModeInstructions } from "#app/reviewQuality";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import { emitActivity } from "#app/utils/cloud/activityFeed";
import { isBackendConfigured } from "#app/utils/cloud/apiUrl";
import { persistLearnings, seedLearningsFile } from "#app/utils/cloud/learnings";
import type { RunContextData } from "#app/utils/cloud/runContextData";
import { saveRunTerminalState } from "#app/utils/cloud/runTerminalStatus";
import { type ResolvedPayload, resolveOutputSchema } from "#app/utils/config/payload";
import { expandOrgSources, githubOrgModuleDeps } from "#app/utils/github/orgModules";
import {
  fetchPreviousSnapshot,
  persistSummary,
  seedSummaryFile,
} from "#app/utils/github/prSummary";
import { getGitHubInstallationToken, type TokenRef } from "#app/utils/github/token";
import { type ResolvedInstructions, resolveInstructions } from "#app/utils/prompt/instructions";
import {
  describeSetupFailure,
  executeLifecycleHook,
  type LifecycleHookResult,
} from "#app/utils/run/lifecycle";
import { logRunStartup } from "#app/utils/run/runStartupLog";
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

  // seed the rolling repo-level learnings tmpfile. the agent reads the file
  // at startup (path is surfaced in the LEARNINGS section of the prompt) and
  // may edit it during the post-run reflection turn. persistLearnings reads
  // it back at end-of-run and PATCHes any changes to Repo.learnings.
  //
  // gated on a configured backend: learnings only have somewhere to persist
  // when a real backend is wired (hosted SaaS / local dev). in a standalone
  // BYOK run there is no store, so seeding the file would only provoke the
  // post-run reflection turn (an extra billed LLM turn) to edit a file whose
  // changes get dropped — and persistLearnings would then PATCH the default
  // marketing host and warn on its 404. leaving learningsFilePath unset makes
  // every downstream consumer (`persistLearnings`, agent harnesses,
  // `resolveInstructions`) treat this as "no learnings affordance this run".
  //
  // wrapped in best-effort try/catch: an unwrapped filesystem failure
  // (ENOSPC, EACCES, hostile sandbox) would unwind into the outer main()
  // catch and flip an otherwise-successful run to "❌ ArkWarden failed".
  //
  // also off when the run's own event is untrusted (a fork's pull request, a
  // comment from a non-collaborator): persistLearnings would refuse to save what
  // the agent wrote, so the reflection turn would only spend model budget.
  const untrustedReason = untrustedTreeReason();
  if (untrustedReason) {
    log.debug(`learnings off for this run: ${untrustedReason}`);
  } else if (isBackendConfigured()) {
    try {
      const learningsPath = await seedLearningsFile({
        tmpdir: params.tmpdir,
        current: runContext.repoSettings.learnings,
      });
      toolState.learningsFilePath = learningsPath;
      // file on disk is the verbatim DB body, so the seed used for
      // change-detection is just `current ?? ""` (trimmed). persistLearnings
      // byte-compares against the trimmed read-back to skip no-op PATCHes.
      toolState.learningsSeed = (runContext.repoSettings.learnings ?? "").trim();
      log.info(
        `» learnings seeded at ${learningsPath} (existing=${runContext.repoSettings.learnings ? "yes" : "no"})`,
      );
      const ctxForExit = toolContext;
      onExitSignal(() => persistLearnings(ctxForExit));
    } catch (err) {
      log.warning(
        `» learnings seed failed: ${errorMessage(err)} — continuing without learnings file`,
      );
    }
  } else {
    log.debug("no backend configured (API_URL unset) — skipping learnings seed + reflection turn");
  }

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

  const instructions = resolveInstructions({
    payload,
    repo: runContext.repo,
    modes: toolContext.modes,
    agentId: toolContext.agentId,
    outputSchema,
    learningsFilePath: toolState.learningsFilePath ?? null,
    learningsHeadings: runContext.repoSettings.learningsHeadings,
    setupHookFailure: describeSetupFailure(setupHook.failure),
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
    log.info(instructions.full);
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

  // OpenCode loads .opencode/plugin/ files at startup. if the repo has any,
  // eagerly await dependency installation so plugin imports can resolve.
  if (toolContext.agentId === "opencode" && !awaitInstallBeforeAgent) {
    const pluginDir = join(process.cwd(), ".opencode", "plugin");
    const hasPlugins =
      existsSync(pluginDir) && readdirSync(pluginDir).some((f) => /\.[jt]sx?$/.test(f));
    if (hasPlugins && toolState.dependencyInstallation?.promise) {
      log.info(
        "» .opencode/plugin/ detected — awaiting dependency installation before agent start",
      );
      await toolState.dependencyInstallation.promise.catch(() => {});
      timer.checkpoint("awaitDepsForPlugins");
    }
  }

  return { subagentDeniedTools, instructions };
}
