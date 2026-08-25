// changes to tool permissions should be reflected in docs/tools.md

import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setGitAuthServer } from "@infraweaver-io/ci/gitAuth";
import { startGitAuthServer } from "@infraweaver-io/ci/gitAuthServer";
import { onExitSignal } from "@infraweaver-io/sandbox/exitHandler";
import { killTrackedChildren } from "@infraweaver-io/sandbox/subprocess";
import { PRODUCT_SLUG } from "#app/brand";
import { findDanglingPromptToolRefs } from "#app/external";
import { startInstallation } from "#app/mcp/dependencies";
import {
  orchestratorToolNames,
  startMcpHttpServer,
  subagentDeniedToolNames,
  type ToolContext,
} from "#app/mcp/server";
import { computeModes } from "#app/modes";
import { prepareRuntime } from "#app/phases/prepareRuntime";
import { type RunTeardownHandles, runAgentWithWatchdogs } from "#app/phases/runAgentWithWatchdogs";
import { mergeRemediationModeInstructions, mergeReviewModeInstructions } from "#app/reviewQuality";
import { emitActivity } from "#app/utils/activityFeed";
import { isBackendConfigured } from "#app/utils/apiUrl";
import { resolveBody } from "#app/utils/body";
import { log } from "#app/utils/cli";
import { createOctokit, writeGitHubUsageSummaryToFile } from "#app/utils/github";
import { resolveInstructions } from "#app/utils/instructions";
import { persistLearnings, seedLearningsFile } from "#app/utils/learnings";
import { describeSetupFailure, executeLifecycleHook } from "#app/utils/lifecycle";
import { resolveRunModel } from "#app/utils/modelResolver";
import {
  ensurePackageManager,
  packageManagerBinDir,
  resolvePackageManagerSpec,
} from "#app/utils/packageManager";
import { aggregateUsage, patchWorkflowRunFields } from "#app/utils/patchWorkflowRunFields";
import { resolveOutputSchema } from "#app/utils/payload";
import { fetchPreviousSnapshot, persistSummary, seedSummaryFile } from "#app/utils/prSummary";
import { handleAgentResult, type MainResult } from "#app/utils/run";
import { renderRunError } from "#app/utils/runErrorRenderer";
import {
  finalizeSuccessRun,
  persistRunArtifacts,
  writeRunErrorOutputs,
} from "#app/utils/runLifecycle";
import { logRunStartup } from "#app/utils/runStartupLog";
import { markRunTerminalReported, saveRunTerminalState } from "#app/utils/runTerminalStatus";
import { createTempDirectory, setupGit, wipeRunnerLeakSurface } from "#app/utils/setup";
import { getGitHubInstallationToken, getMcpTokenRefresh, resolveTokens } from "#app/utils/token";
import {
  cleanupVertexCredentials,
  materializeVertexCredentials,
  type VertexCredentials,
} from "#app/utils/vertex";
import { resolveRun } from "#app/utils/workflow";

export { Inputs } from "#app/utils/payload";
// MainResult's canonical home is now `#app/utils/run` (next to its sole
// producer, handleAgentResult); re-export it here so `#app/main` importers —
// including `src/index.ts` — keep resolving it. See the type's doc comment for
// why it moved (breaking the main ⇄ utils/run import cycle). Re-exported from
// the value imported alongside handleAgentResult below.
export type { MainResult };

export async function main(): Promise<MainResult> {
  // Phases return values; main() keeps the scopes — the `await using` disposables
  // below must not be acquired inside a phase, which would dispose them on return.
  const { timer, toolState, payload, runContext, authorizedModels, usageSummaryPath } =
    await prepareRuntime();

  // Written by phase 4 as each handle exists, so the catch/finally below reaches
  // them even when that phase is what threw.
  const teardown: RunTeardownHandles = {
    activityTimeout: null,
    safetyNetTimer: undefined,
    todoTracker: undefined,
  };

  // resolve tokens first — acquireNewToken needs OIDC env vars for token exchange
  await using tokenRef = await resolveTokens({ push: payload.push });

  // wipe the GHA runner's known credential leak surface inside $RUNNER_TEMP
  // before the agent spawns. our installation token is already in memory
  // (tokenRef above), and setupGit's includeIf strip handles the matching
  // dangling references in the user's .git/config. see wipeRunnerLeakSurface
  // for the leak inventory and threat model.
  wipeRunnerLeakSurface();

  // clear OIDC env vars to prevent the agent from minting tokens. this is NOT
  // gated on shell mode: `shell: "enabled"` widens the command surface, it does
  // not grant credential access, and resolveTokens() above already took what the
  // engine needs. inheritEnv() also denies the pair, so this is defence in depth.
  delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;

  // create octokit with MCP token for GitHub API calls. the refresh fn lets it
  // re-acquire a fresh token on a 401 (post-mint replication window). see #891.
  const octokit = createOctokit(tokenRef.mcpToken, getMcpTokenRefresh());

  const runInfo = await resolveRun({ octokit });
  let toolContext: ToolContext | undefined;
  let progressCallbackDisabled = false;
  let vertexCredentials: VertexCredentials | undefined;

  try {
    if (payload.cwd && process.cwd() !== payload.cwd) {
      process.chdir(payload.cwd);
    }

    const tmpdir = createTempDirectory();

    // resolve body - fetches body_html and converts to markdown if images present
    // this ensures agents receive markdown with working signed image URLs
    const originalBody = payload.event.body;
    const resolvedBody = await resolveBody({
      event: payload.event,
      octokit,
      repo: runContext.repo,
      tmpdir,
      githubToken: tokenRef.mcpToken,
    });
    if (resolvedBody !== originalBody) {
      payload.event.body = resolvedBody;
      // also update prompt if original body was included there
      if (originalBody && payload.prompt.includes(originalBody)) {
        payload.prompt = payload.prompt.split(originalBody).join(resolvedBody ?? "");
      }
    }

    await using gitAuthServer = await startGitAuthServer(tmpdir, { userAgent: PRODUCT_SLUG });
    setGitAuthServer(gitAuthServer);

    // Resolve the model + auth in one call: BYOK gate → managed EU Bedrock proxy
    // overlay → env patch → api-key validation. Surfaces a BillingError if the org
    // has no payment method; keeps the free fallback if the proxy isn't live.
    const routed = await resolveRunModel({
      slug: payload.model,
      plan: runContext.plan,
      credential: runContext.apiToken,
      authorized: authorizedModels,
      repo: { owner: runContext.repo.owner, name: runContext.repo.name },
    });
    for (const warning of routed.warnings) {
      log.warning(warning);
    }
    if (routed.fallback) {
      toolState.modelFallback = { from: routed.fallback.from };
    }

    const resolvedModel = routed.model;
    const effectiveSlug = routed.effectiveSlug;
    const agent = routed.agent;

    vertexCredentials = materializeVertexCredentials({ model: resolvedModel });

    // surface the effective model in comment/review footers. payload.model is
    // just the stored slug (often undefined when the agent auto-selects).
    toolState.model = resolvedModel ?? effectiveSlug;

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
      await ensurePackageManager({ spec: pmSpec, binDir: packageManagerBinDir(tmpdir) });
    }
    timer.checkpoint("packageManager");

    // execute the setup lifecycle hook (runs once at initialization). best-effort:
    // a failure no longer aborts the run — we warn the operator and surface it to
    // the agent via the SETUP HOOK FAILED banner so it can verify the env and adapt.
    const setupHook = await executeLifecycleHook({
      event: "setup",
      script: runContext.repoSettings.setupScript,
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
    toolContext = {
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
      prApproveEnabled: runContext.repoSettings.prApproveEnabled,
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
      runId: runInfo.runId,
      mcpServerUrl: "",
      mcpServerToken: "",
      tmpdir,
      oss: runContext.oss,
      plan: runContext.plan,
      resolvedModel,
    };
    // Hand the `post:` hook what it needs to close the activity trail if this
    // process never gets to. Written HERE — as early as the credential and repo
    // are both known — because the runs it exists for are exactly the ones that
    // die partway: a cancellation or an OOM never reaches a later save.
    saveRunTerminalState(toolContext);

    await using mcpHttpServer = await startMcpHttpServer(toolContext, { outputSchema });
    toolContext.mcpServerUrl = mcpHttpServer.url;
    toolContext.mcpServerToken = mcpHttpServer.token;
    log.info(`» MCP server started at ${mcpHttpServer.url}`);
    timer.checkpoint("mcpServer");

    // derive the subagent deny set from the same tool registry the server just
    // registered (each tool's `mutates` flag), to embed into the agent's gate.
    const subagentDeniedTools = subagentDeniedToolNames(toolContext, outputSchema);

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
    // catch and flip an otherwise-successful run to "❌ Infraweaver failed".
    if (isBackendConfigured()) {
      try {
        const learningsPath = await seedLearningsFile({
          tmpdir,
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
          `» learnings seed failed: ${err instanceof Error ? err.message : String(err)} — continuing without learnings file`,
        );
      }
    } else {
      log.debug(
        "no backend configured (API_URL unset) — skipping learnings seed + reflection turn",
      );
    }

    // seed the rolling PR summary tmpfile when the dispatcher requested it.
    // gated on event being a PR — issue/workflow_dispatch runs have no
    // summarySnapshot to maintain. file path is exposed to the agent via
    // the select_mode response addendum (src/mcp/selectMode.ts).
    if (payload.generateSummary && payload.event.is_pr && payload.event.issue_number) {
      const previousSnapshot = await fetchPreviousSnapshot(toolContext, payload.event.issue_number);
      const filePath = await seedSummaryFile({ tmpdir, previousSnapshot });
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
      modes,
      agentId,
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
      agentId,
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

    // OpenCode loads .opencode/plugin/ files at startup. if the repo has any,
    // eagerly await dependency installation so plugin imports can resolve.
    if (agentId === "opencode") {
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

    const outcome = await runAgentWithWatchdogs({
      agent,
      payload,
      toolContext,
      toolState,
      instructions,
      resolvedModel,
      mcpServerUrl: mcpHttpServer.url,
      mcpServerToken: mcpHttpServer.token,
      tmpdir,
      subagentDeniedTools,
      vertexCredentials,
      stopScript: runContext.repoSettings.stopScript,
      apiToken: runContext.apiToken,
      // Idempotent — the `await using` cleanup at block exit stays safe after this.
      stopToolPlane: () => mcpHttpServer[Symbol.asyncDispose](),
      // Live read, not a snapshot: the catch below flips this the moment it runs.
      isProgressDisabled: () => progressCallbackDisabled,
      handles: teardown,
    });
    const { result } = outcome;

    // accumulate top-level agent usage
    if (result.usage) {
      toolState.usageEntries.push(result.usage);
    }

    // validate this before writing job summary to avoid masking the error
    if (outputSchema && !toolState.output) {
      throw new Error(
        "output_schema was provided but agent did not call set_output — structured output is required",
      );
    }

    // success-path cleanup: postReview → persistSummary → persistLearnings →
    // failure-error-report → stranded-comment cleanup → job summary → output
    // marker. each step is best-effort; see `finalizeSuccessRun` for ordering
    // rationale (notably: progress-comment deletion lives in
    // create_pull_request_review for review-mode runs, so deletion here
    // covers the non-review success paths).
    await finalizeSuccessRun({
      toolContext,
      toolState,
      result,
      repo: runContext.repo,
      // Prefer the run-context-resolved credential (an explicit org token, or the
      // run token Cloud mints from our OIDC identity on the App path) over the
      // raw `api_token` input — the latter is empty under tokenless OIDC, and the
      // OIDC env is already stripped here so reportToCloud can't re-mint one.
      cloudApiToken: toolContext.apiToken || payload.cloudApiToken,
    });

    emitActivity(toolContext, {
      phase: "completed",
      message: "Run finished — the report and any pull request are on the way.",
    });
    // The engine closed its own trail, so the post hook must not add a second,
    // contradictory terminal line.
    markRunTerminalReported();

    return await handleAgentResult({
      result,
      toolContext,
      silent: payload.event.silent ?? false,
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "unknown error occurred";
    progressCallbackDisabled = true;
    teardown.todoTracker?.cancel();
    killTrackedChildren();
    log.error(errorMessage);

    // classify (BillingError reclassification + hang detection + API-key auth
    // detection) and render to {summary, comment} markdown bodies.
    const rendered = renderRunError({
      errorMessage,
      repo: runContext.repo,
      agentDiagnostic: toolState.agentDiagnostic,
    });
    await writeRunErrorOutputs({ rendered, toolState });

    // ACT-1 — close the live trail on the failure path too. Without this the
    // dashboard would show a run stuck mid-progress forever, which reads as
    // "still going" rather than "this failed" — the more misleading of the two.
    if (toolContext) {
      emitActivity(toolContext, { phase: "failed", message: errorMessage });
      // Handled failure IS a closed trail — the hook stands down.
      markRunTerminalReported();
    }

    // best-effort cleanup: review dispatch, summary persist, learnings persist.
    // a partial edit before the crash is still worth keeping.
    if (toolContext) {
      await persistRunArtifacts(toolContext);
    }

    return {
      success: false,
      error: errorMessage,
    };
  } finally {
    teardown.activityTimeout?.stop();
    if (teardown.safetyNetTimer) clearTimeout(teardown.safetyNetTimer);
    // also reap on the success-with-failure path (agent returned
    // `{success: false}`) which skips the catch above and would otherwise hang
    // ~60s on the eager dep install. idempotent SIGKILL. see #862.
    killTrackedChildren();
    if (usageSummaryPath) {
      // a write error here (ENOSPC, EACCES, dirname removed) must not mask
      // either the try's successful return or the catch's error return.
      // the summary is informational — log and move on.
      try {
        await writeGitHubUsageSummaryToFile(usageSummaryPath);
      } catch (err) {
        log.debug(
          `failed to write usage summary to ${usageSummaryPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // persist aggregated token + cost usage to the WorkflowRun row.
    // this is the single shared cleanup path across every agent implementation:
    // each agent harness returns a single AgentUsage from agent.run() that
    // already aggregates its internal retries via mergeAgentUsage, and the
    // success branch above pushes that entry into toolState.usageEntries.
    // aggregateUsage sums across those entries (one per agent.run()).
    //
    // caveat: if the agent promise rejected (timeout or uncaught throw) the
    // usage was never pushed, so nothing gets persisted for that run. runs
    // that returned AgentResult with success=false still report their partial
    // usage because the harness populates AgentUsage before returning.
    if (toolContext) {
      const patch = aggregateUsage(toolState.usageEntries);
      if (Object.keys(patch).length > 0) {
        await patchWorkflowRunFields(toolContext, patch);
      }
    }
    cleanupVertexCredentials(vertexCredentials);
  }
}
