// changes to tool permissions should be reflected in docs/tools.md

import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { setGitAuthServer } from "@arkwarden/ci/gitAuth";
import { startGitAuthServer } from "@arkwarden/ci/gitAuthServer";
import { errorMessage } from "@arkwarden/core/errors";
import { killTrackedChildren } from "@arkwarden/sandbox/subprocess";
import { PRODUCT_SLUG } from "#app/brand";
import { operatorAllowsWorkflowPaths, runMode } from "#app/mcp/guardrails/paths";
import { ASKPASS_DIR_PREFIX } from "#app/mcp/harnessSeal";
import { startMcpHttpServer, type ToolContext } from "#app/mcp/server";
import { captureGateScan } from "#app/mcp/terraform/gateScanSession";
import { capturePolicyGate } from "#app/mcp/terraform/policyGate";
import { DIAGRAM_GRAPH_PATH, prepareDiagramRenderer } from "#app/mcp/terraform/reviewDiagram";
import { fullyScannedDelta, scanSessionOf } from "#app/mcp/terraform/scanSession";
import { runApplyCommand } from "#app/phases/applySuggestions";
import { prepareRuntime } from "#app/phases/prepareRuntime";
import { resolveFixedFindingThreads } from "#app/phases/resolveFixedThreads";
import { resolveModelAndAuth } from "#app/phases/resolveModelAndAuth";
import { findReviewOfHead, runReviewWithoutAgent } from "#app/phases/reviewEntry";
import { type RunTeardownHandles, runAgentWithWatchdogs } from "#app/phases/runAgentWithWatchdogs";
import { armToolPlane, buildToolContext } from "#app/phases/startToolPlane";
import { resolveToolSelection, triggererBelowWriteReason } from "#app/scan/index";
import { startAnthropicFederation } from "#app/utils/agent/anthropicFederation";
import { FreeModelNotAllowedError } from "#app/utils/agent/freeModelPolicy";
import { hasManagedProxySession } from "#app/utils/agent/proxyModel";
import { cleanupVertexCredentials, type VertexCredentials } from "#app/utils/agent/vertex";
import { log } from "#app/utils/cli";
import { emitTerminalActivity } from "#app/utils/cloud/activityFeed";
import { markRunTerminalReported } from "#app/utils/cloud/runTerminalStatus";
import { resolveBody } from "#app/utils/github/body";
import {
  createOctokit,
  readOidcCreds,
  writeGitHubUsageSummaryToFile,
} from "#app/utils/github/github";
import { aggregateUsage, patchWorkflowRunFields } from "#app/utils/github/patchWorkflowRunFields";
import { getMcpTokenRefresh, resolveTokens } from "#app/utils/github/token";
import { resolveRun } from "#app/utils/github/workflow";
import { dropOidcCreds } from "#app/utils/oidcHandoff";
import { fetchReviewHistory } from "#app/utils/reviewHistory";
import { findingsPresentationOf } from "#app/utils/run/findingsPresentation";
import { handleAgentResult, type MainResult } from "#app/utils/run/run";
import { renderRunError } from "#app/utils/run/runErrorRenderer";
import {
  finalizeSuccessRun,
  inconclusiveGateFailure,
  persistRunArtifacts,
  writeRunErrorOutputs,
} from "#app/utils/run/runLifecycle";
import { sharedTempDirectory, wipeRunnerLeakSurface } from "#app/utils/setup/setup";
import { flushTelemetry, initTelemetry, type SpanHandle, startSpan } from "#app/utils/telemetry";

export { Inputs } from "#app/utils/config/payload";
// MainResult's canonical home is now `#app/utils/run/run` (next to its sole
// producer, handleAgentResult); re-export it here so `#app/main` importers —
// including `src/index.ts` — keep resolving it. See the type's doc comment for
// why it moved (breaking the main ⇄ utils/run import cycle). Re-exported from
// the value imported alongside handleAgentResult below.
export type { MainResult };

/**
 * Trace wrapper. The run span has to outlive `runMain`'s own try/finally,
 * because the first statements of a run — runtime preparation, token
 * resolution — sit OUTSIDE it: a run that dies in setup is exactly the one an
 * operator wants a trace for, and would otherwise export nothing at all.
 */
export async function main(): Promise<MainResult> {
  // No-op unless an OTLP endpoint is set in the environment (never from repo
  // config — see utils/telemetry.ts).
  initTelemetry();
  const runSpan = startSpan("arkwarden run");
  let failed = false;
  try {
    const result = await runMain(runSpan);
    // A HANDLED failure returns `{success:false}` rather than throwing — that is
    // the common shape (`runMain`'s own catch renders the error and returns),
    // so keying the span's status on the throw alone would mark nearly every
    // failed run OK. The thrown case below is the rarer one: a setup failure
    // before `runMain`'s try is entered.
    failed = !result.success;
    return result;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // The ONLY place the span is ended. `runMain` attaches the run's attributes
    // but never finishes it, because only this frame knows whether the run
    // failed — and a setup failure, which never reaches `runMain`'s finally at
    // all, still exports a span from here.
    runSpan.end({}, failed);
    await flushTelemetry();
  }
}

async function runMain(runSpan: SpanHandle): Promise<MainResult> {
  // Phases return values; main() keeps the scopes — the `await using` disposables
  // below must not be acquired inside a phase, which would dispose them on return.
  const { timer, toolState, payload, runContext, authorizedModels, reviewEntry, usageSummaryPath } =
    await prepareRuntime();

  // A pinned Terraform review of a native pull_request run may need no agent at
  // all: a draft or a diff with no Terraform is skipped, and a fork is scanned
  // without a model. Decided HERE, before a credential is minted — a fork's
  // token is read-only and its secrets are withheld, and nothing should try.
  if (reviewEntry.kind === "skip" || reviewEntry.kind === "scan-only") {
    return await runReviewWithoutAgent(reviewEntry, { payload, toolState });
  }

  // Written by phase 4 as each handle exists, so the catch/finally below reaches
  // them even when that phase is what threw.
  const teardown: RunTeardownHandles = {
    activityTimeout: null,
    safetyNetTimer: undefined,
    todoTracker: undefined,
  };

  // resolve tokens first — acquireNewToken needs OIDC env vars for token exchange
  // the git token loses `workflows` when the run is steered by an outsider: a triggerer
  // known to be below write access, or a fork's pull request. it is also withheld unless the
  // operator named a workflow path in `allowed_paths`: no mode pushes a workflow otherwise
  // (the push gate refuses it), so the credential has no legitimate use and carries no reach
  await using tokenRef = await resolveTokens({
    push: payload.push,
    mode: payload.mode,
    apply: reviewEntry.kind === "apply",
    workflows:
      operatorAllowsWorkflowPaths(payload.allowedPaths) &&
      !(triggererBelowWriteReason(payload) || payload.pullRequest?.fork),
  });

  // wipe the GHA runner's known credential leak surface inside $RUNNER_TEMP
  // before the agent spawns. our installation token is already in memory
  // (tokenRef above), and setupGit's includeIf strip handles the matching
  // dangling references in the user's .git/config. see wipeRunnerLeakSurface
  // for the leak inventory and threat model.
  wipeRunnerLeakSurface();

  // stop holding the OIDC request credentials, so no code the run starts from here can reach
  // them. this is NOT gated on shell mode: `shell: "enabled"` widens the command surface, it
  // does not grant credential access, and resolveTokens() above already took what the engine
  // needs. the action's own entry point started this process WITHOUT the variables in its
  // environment (`entry.ts` re-execs, see `utils/oidcHandoff`), which is what keeps them out of
  // /proc/<pid>/environ; this drops the in-memory copy and unsets them where a run was not
  // started that way (Windows, `arkwarden-refactor gha` invoked directly). inheritEnv() also denies
  // the pair, so this is defence in depth.
  // keyless Anthropic mints its token from the same request credentials, and re-mints it every
  // couple of minutes, so it takes its copy now (in memory only, like keyless signing does).
  const federationOidc = readOidcCreds();
  dropOidcCreds();

  // create octokit with MCP token for GitHub API calls. the refresh fn lets it
  // re-acquire a fresh token on a 401 (post-mint replication window). see #891.
  const octokit = createOctokit(tokenRef.mcpToken, getMcpTokenRefresh());

  // `@arkwarden apply` commits a review's proven suggestions and needs nothing
  // else: no model, no checkout of the PR's code.
  if (reviewEntry.kind === "apply") {
    const outcome = await runApplyCommand(
      {
        octokit,
        owner: runContext.repo.owner,
        name: runContext.repo.name,
        allowedPaths: payload.allowedPaths,
        protectedPaths: payload.protectedPaths,
        push: payload.push,
      },
      reviewEntry.comment,
    );
    return { success: outcome.kind !== "failed" };
  }

  // a head the engine already reviewed (a reopen, a re-run) gets its gate
  // re-evaluated for the check and no second review — no model runs.
  if (reviewEntry.kind === "review") {
    const reviewedIn = await findReviewOfHead({
      octokit,
      owner: runContext.repo.owner,
      name: runContext.repo.name,
      pr: reviewEntry.pr,
    }).catch(() => undefined);
    if (reviewedIn) {
      return await runReviewWithoutAgent(
        { kind: "scan-only", pr: reviewEntry.pr, reviewedIn },
        { payload, toolState },
      );
    }
  }

  const runInfo = await resolveRun({ octokit });
  let toolContext: ToolContext | undefined;
  let progressCallbackDisabled = false;
  let vertexCredentials: VertexCredentials | undefined;

  try {
    if (payload.cwd && process.cwd() !== payload.cwd) {
      process.chdir(payload.cwd);
    }

    const tmpdir = sharedTempDirectory();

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

    // the askpass scripts go in a directory of their own (0700, from mkdtemp): the agent's native
    // tools are denied it and its shell sees an empty tmpfs there, since the temp dir is its HOME
    const askpassDir = mkdtempSync(join(tmpdir, ASKPASS_DIR_PREFIX));
    await using gitAuthServer = await startGitAuthServer(askpassDir, { userAgent: PRODUCT_SLUG });
    setGitAuthServer(gitAuthServer);

    // Phase 2 — model + auth routing, and the Vertex secret when the route
    // needs one. `vertexCredentials` (cleaned in the finally) is assigned off
    // the RETURN value: the phase materializes the secret as its last fallible
    // statement, so a throw inside it leaves nothing on disk to clean.
    // A review the free hosted model would have served, on a private or Cloud-connected repository
    // that did not opt in, runs model-free (the scan delta) instead of failing: the one mode with a
    // model-free form. Every other run reports the error with the three ways out.
    let routed: Awaited<ReturnType<typeof resolveModelAndAuth>>;
    try {
      routed = await resolveModelAndAuth({ payload, runContext, authorizedModels, toolState });
    } catch (error) {
      if (error instanceof FreeModelNotAllowedError && reviewEntry.kind === "review") {
        log.warning(`» ${error.message}`);
        return await runReviewWithoutAgent(
          { kind: "scan-only", pr: reviewEntry.pr, withoutModel: error.summary },
          { payload, toolState },
        );
      }
      throw error;
    }
    vertexCredentials = routed.vertexCredentials;
    const { agent, resolvedModel } = routed;

    // Keyless Anthropic (workload identity federation): mint the job's OIDC token into a private
    // file and keep it fresh until the run ends. After the model is routed, because only the route
    // knows whether Claude Code will call Anthropic with it (not on opencode, another provider's
    // model, or the managed proxy's own `ANTHROPIC_AUTH_TOKEN`). Still before any model call, so a
    // missing `id-token` permission or a stray API key fails here, in words, rather than at a 401.
    await using _anthropicFederation = await startAnthropicFederation({
      creds: federationOidc,
      route: {
        agent: agent.name,
        model: resolvedModel,
        managedProxy: hasManagedProxySession(),
      },
    });

    // Phase 3, first half — git, package-manager pin, setup hook, and the
    // ToolContext with its server fields still blank. The context reaches the
    // catch/finally below through `publish`, invoked the moment it is
    // constructed — a return value cannot carry it out of a call that threw.
    const built = await buildToolContext({
      payload,
      runContext,
      toolState,
      tokenRef,
      octokit,
      agent,
      resolvedModel,
      runId: runInfo.runId,
      tmpdir,
      timer,
      publish: (ctx) => {
        toolContext = ctx;
      },
    });
    const { outputSchema } = built;
    if (outputSchema) toolState.outputRequired = true;

    await using mcpHttpServer = await startMcpHttpServer(built.toolContext, { outputSchema });
    built.toolContext.mcpServerUrl = mcpHttpServer.url;
    built.toolContext.mcpServerToken = mcpHttpServer.token;
    log.info(`» MCP server started at ${mcpHttpServer.url}`);
    timer.checkpoint("mcpServer");

    // Phase 3, second half — everything that needs the server to be live:
    // the subagent deny set, summary seeding, the queued activity
    // line, and the resolved instructions.
    const plane = await armToolPlane({
      built,
      payload,
      runContext,
      toolState,
      agent,
      resolvedModel,
      tmpdir,
      timer,
    });
    const { subagentDeniedTools, instructions } = plane;

    // both gates are decided HERE — on the checkout the run was invoked on, from
    // configuration alone — so no agent choice can move either verdict.
    // a reviewed PR also scans its base, so the gate and the review see only
    // the findings the PR introduced.
    // a shallow checkout is deepened here, with the run's git token: the scan's own fetch has none
    if (reviewEntry.kind === "review") {
      await fetchReviewHistory({
        cwd: payload.cwd ?? process.cwd(),
        baseSha: reviewEntry.pr.baseSha,
        headSha: reviewEntry.pr.headSha,
        range: resolveToolSelection(payload).enabled("betterleaks"),
        token: () => tokenRef.gitToken,
      });
    }
    await captureGateScan(
      built.toolContext,
      undefined,
      reviewEntry.kind === "review" ? reviewEntry.pr : undefined,
    );
    capturePolicyGate(built.toolContext);
    timer.checkpoint("gateScan");

    // the diagram's renderer is fetched here, in this process and before the model runs, and
    // only for a review that asked for a diagram and has a graph to draw (no download otherwise);
    // a failure is a warning, never a failed review.
    await prepareDiagramRenderer(
      payload.diagram && reviewEntry.kind === "review" && existsSync(DIAGRAM_GRAPH_PATH),
    );

    // a finding the PR no longer introduces closes its thread here (only when the scan covered
    // everything, so a scanner that did not run is never read as "fixed"), from the
    // delta alone — before the agent reads the threads, never by its judgement.
    const delta = fullyScannedDelta(scanSessionOf(toolState));
    if (reviewEntry.kind === "review" && delta) {
      toolState.fixedThreads = await resolveFixedFindingThreads({
        octokit,
        owner: runContext.repo.owner,
        name: runContext.repo.name,
        pullNumber: reviewEntry.pr.number,
        delta,
      }).catch((error) => {
        log.warning(`» review: could not check earlier finding threads — ${errorMessage(error)}`);
        return undefined;
      });
    }

    const outcome = await runAgentWithWatchdogs({
      agent,
      payload,
      toolContext: built.toolContext,
      toolState,
      instructions,
      resolvedModel,
      mcpServerUrl: mcpHttpServer.url,
      mcpServerToken: mcpHttpServer.token,
      tmpdir,
      subagentDeniedTools,
      vertexCredentials,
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

    // validate this before writing job summary to avoid masking the error. a failed
    // run is reported by its own error below: its missing output is a symptom, and
    // naming it here would replace the real cause (usage limit, provider failure).
    if (result.success && outputSchema && !toolState.output) {
      throw new Error(
        "output_schema was provided but agent did not call set_output — structured output is required",
      );
    }

    // success-path cleanup: postReview → persistSummary →
    // failure-error-report → stranded-comment cleanup → job summary → output
    // marker. each step is best-effort; see `finalizeSuccessRun` for ordering
    // rationale (notably: progress-comment deletion lives in
    // create_pull_request_review for review-mode runs, so deletion here
    // covers the non-review success paths).
    await finalizeSuccessRun({
      toolContext: built.toolContext,
      toolState,
      result,
      repo: runContext.repo,
      // Prefer the run-context-resolved credential (an explicit org token, or the
      // run token Cloud mints from our OIDC identity on the App path) over the
      // raw `api_token` input — the latter is empty under tokenless OIDC, and the
      // OIDC env is already stripped here so reportToCloud can't re-mint one.
      cloudApiToken: built.toolContext.apiToken || payload.cloudApiToken,
    });

    const handled = await handleAgentResult({
      result,
      toolContext: built.toolContext,
      silent: payload.event.silent ?? false,
    });
    // an inconclusive gate fails a run that otherwise succeeded, when asked to.
    const blocked = inconclusiveGateFailure(toolState, payload.blockOnInconclusive);
    const final: MainResult =
      handled.success && blocked ? { ...handled, success: false, error: blocked } : handled;

    // Close the live trail with the verdict the job will actually have: a failed agent, a
    // failed delivery or a failed gate must not read "completed".
    const closed = await emitTerminalActivity(
      built.toolContext,
      final.success
        ? {
            phase: "completed",
            message: "Run finished — the report and any pull request are on the way.",
          }
        : { phase: "failed", message: final.error || "Agent execution failed" },
    );
    // The engine closed its own trail, so the post hook must not add a second,
    // contradictory terminal line. An event the Cloud did not accept closed nothing.
    if (closed) markRunTerminalReported();
    return final;
  } catch (error) {
    // NOT `errorMessage()` from @arkwarden/core/errors: this string is
    // both classified by `renderRunError` (startsWith/substring matches) and
    // published verbatim into the job summary and the PR comment, so widening
    // it is a copy change, not a mechanical swap.
    const message = error instanceof Error ? error.message : "unknown error occurred";
    progressCallbackDisabled = true;
    teardown.todoTracker?.cancel();
    killTrackedChildren();
    log.error(message);

    // classify (BillingError reclassification + hang detection + API-key auth
    // detection) and render to {summary, comment} markdown bodies.
    const rendered = renderRunError({
      errorMessage: message,
      repo: runContext.repo,
      agentDiagnostic: toolState.agentDiagnostic,
      thrown: error,
    });
    await writeRunErrorOutputs({
      rendered,
      toolState,
      requiredControls: payload.requiredControls,
      presentation: findingsPresentationOf(payload, toolState),
    });

    // ACT-1 — close the live trail on the failure path too. Without this the
    // dashboard would show a run stuck mid-progress forever, which reads as
    // "still going" rather than "this failed" — the more misleading of the two.
    if (toolContext) {
      const closed = await emitTerminalActivity(toolContext, { phase: "failed", message });
      // A handled failure whose terminal event was accepted IS a closed trail — the hook stands down.
      if (closed) markRunTerminalReported();
    }

    // best-effort cleanup: review dispatch, summary persist.
    // a partial edit before the crash is still worth keeping.
    if (toolContext) {
      await persistRunArtifacts(toolContext);
    }

    return {
      success: false,
      error: message,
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
        log.debug(`failed to write usage summary to ${usageSummaryPath}: ${errorMessage(err)}`);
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
    const usage = aggregateUsage(toolState.usageEntries);
    if (toolContext) {
      if (Object.keys(usage).length > 0) {
        await patchWorkflowRunFields(toolContext, usage);
      }
    }
    cleanupVertexCredentials(vertexCredentials);

    // Attach what an operator actually asks a trace: which mode ran, on which
    // model, and what it cost. ATTRIBUTES ONLY — `main`'s finally ends the span
    // and records the status, because this frame runs on the success and the
    // handled-failure paths alike and cannot tell them apart.
    const tokens =
      (usage.inputTokens ?? 0) +
      (usage.outputTokens ?? 0) +
      (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0);
    runSpan.attr({
      "run.mode": runMode({ toolState, payload }) ?? "unpinned",
      "run.model": toolState.model ?? payload.model ?? "auto",
      ...(tokens > 0 ? { "run.tokens": tokens } : {}),
      ...(usage.costUsd != null ? { "run.cost_usd": usage.costUsd } : {}),
    });
  }
}
