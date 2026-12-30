import { resolveGit } from "@arkwarden/ci/gitAuth";
import { Timer } from "@arkwarden/core/timer";
import { onExitSignal } from "@arkwarden/sandbox/exitHandler";
import { agents } from "#app/agents/index";
import { resolveRepositoryVisibility } from "#app/host/github/visibility";
import { bindTriggeringPull } from "#app/mcp/scope";
// installs the sandbox host and its default allow-list, which the payload's policy replaces below
import "#app/mcp/sandboxHost";
import { configureShellNetwork } from "@arkwarden/sandbox/network";
import { classifyReviewEntry, type ReviewEntry } from "#app/phases/reviewEntry";
import {
  BaseRefUnavailableError,
  configureTerraformSandbox,
  markRunStartedByOutsider,
  markTreeUntrusted,
  markTreeWritableDuringRun,
  untrustedEventReason,
} from "#app/scan/index";
import { initToolState, type ToolState } from "#app/toolState";
import { decideFreeModelPolicy, isCloudConnected } from "#app/utils/agent/freeModelPolicy";
import { captureModelAuthority } from "#app/utils/agent/modelResolver";
import { log } from "#app/utils/cli";
import type { RunContextData } from "#app/utils/cloud/runContextData";
import { resolveRunContextData } from "#app/utils/cloud/runContextData";
import { redeemRunTokenClaim } from "#app/utils/cloud/runTokenClaim";
import { seedScanSessionLibraries } from "#app/utils/cloud/scanSessionSeed";
import { applyOverrides } from "#app/utils/config/overrides";
import {
  type ResolvedPayload,
  resolvePayload,
  resolvePromptInput,
} from "#app/utils/config/payload";
import { createOctokit, writeGitHubUsageSummaryToFile } from "#app/utils/github/github";
import { getJobToken } from "#app/utils/github/token";
import { lookupTriggererPermission } from "#app/utils/github/triggererPermission";
import {
  IMPORT_HANDOFF_LABEL,
  readCheckoutFacts,
  verifyImportHandoff,
} from "#app/utils/importHandoff";
import { normalizeEnv } from "#app/utils/normalizeEnv";
import { actionEnv, liveEnv, setEnvVar, unsetEnvVar } from "#app/utils/processEnv";
import { assertNoCloudCredentials } from "#app/utils/run/cloudCredentialGuard";
import { decideFindingDetails } from "#app/utils/run/findingDetails";
import { pinTrustedGit } from "#app/utils/run/lifecycle";
import { createTempDirectory } from "#app/utils/setup/setup";

/** The variable the base fetch of `@arkwarden/scan` reads the Action's token from. */
const BASE_FETCH_TOKEN_ENV = "ARKWARDEN_BASE_FETCH_TOKEN";

/**
 * Phase 1 of the run — everything that must be true before a credential is minted.
 *
 * Stops just short of `resolveTokens()`, which produces an `await using`
 * disposable: a phase that acquired one would dispose it on return, before the
 * agent ever ran. Phases return values; `main()` keeps the scopes.
 */
export type RuntimePreparation = {
  timer: Timer;
  toolState: ToolState;
  payload: ResolvedPayload;
  runContext: RunContextData;
  /** BYOK model authority captured off the installed OpenCode CLI. Feeds `resolveRunModel`.
   *  Empty for a run that calls no model (see `reviewEntry`): the CLI is not installed for it. */
  authorizedModels: Set<string>;
  /** How a pinned Terraform review of a native pull request enters the run. A `skip`,
   *  `scan-only` or `apply` entry needs no agent. */
  reviewEntry: ReviewEntry;
  /** Set when the worker asked for a usage summary file; `main()`'s `finally` writes it. */
  usageSummaryPath: string | undefined;
};

export async function prepareRuntime(): Promise<RuntimePreparation> {
  // normalize env var names to uppercase (handles case-insensitive workflow files)
  normalizeEnv();

  // apply caller-supplied env overrides — JSON object forwarded as the
  // UNSAFE_OVERRIDES env var (NOT a `with:` input). gated by `actions:write`
  // on the repo and sets only the names on the allow-list in
  // utils/config/overrides.ts, which has its threat model and its usage.
  // the `unsafe` prefix is intentional: GH echoes the env-block value in the
  // step-header log, so the raw JSON is visible to anyone with `actions:read`.
  const overridesRaw = actionEnv.UNSAFE_OVERRIDES ?? "";
  if (overridesRaw.trim()) {
    const result = applyOverrides({ raw: overridesRaw, env: liveEnv() });
    if (result.applied.length > 0) {
      log.info(`» applied ${result.applied.length} env override(s): ${result.applied.join(", ")}`);
    }
    if (result.denied.length > 0) {
      log.warning(
        `» refused to override ${result.denied.length} env var(s): ${result.denied.join(", ")}. ` +
          "unsafe_overrides sets only provider credentials, model settings, API_URL, LOG_LEVEL, TF_LOG and TF_VAR_*",
      );
    }
  }

  // the agent job holds no cloud credential (terraform runs in a separate credentials job), and
  // this is checked on the environment the workflow handed over, after any override and before
  // anything the engine sets for itself (the Vertex route writes its own credentials file later)
  assertNoCloudCredentials();

  // a split job passes `api_token` as a one-time claim (`claim:<id>`) rather than a token,
  // which a job output could not mask. Redeem it before anything reads the input: this
  // swaps the run token in for the claim, masked, so the rest of the run sees a token.
  await redeemRunTokenClaim();

  // write usage summary on SIGINT/SIGTERM so the worker can read it after sandbox.exec
  const usageSummaryPath = actionEnv.ARKWARDEN_USAGE_SUMMARY_PATH;
  if (usageSummaryPath) {
    onExitSignal(() => writeGitHubUsageSummaryToFile(usageSummaryPath));
  }

  const timer = new Timer();

  // parse prompt early to extract progressComment for toolState
  const resolvedPromptInput = resolvePromptInput();

  const toolState = initToolState({
    progressComment:
      typeof resolvedPromptInput !== "string" ? resolvedPromptInput.progressComment : undefined,
  });

  // resolve and fingerprint git binary before any agent code runs
  resolveGit();
  // ...and pin the one lifecycle hooks clean up with, at the same moment.
  pinTrustedGit();

  // get job token for initial API calls
  const jobToken = getJobToken();
  const initialOctokit = createOctokit(jobToken);
  // Called for its side effect: `createTempDirectory()` sets ARKWARDEN_TEMP_DIR,
  // which `installFromNpmTarball` reads when the opencode CLI install runs below
  // for BYOK introspection, and which agent + mcp server setup further down also
  // consume. The returned path isn't needed directly here.
  createTempDirectory();

  const runContext = await resolveRunContextData({ octokit: initialOctokit, token: jobToken });
  timer.checkpoint("runContextData");

  // NOTE: no env allowlist from the run-context. It overrides the sensitive-name
  // deny, so a response from the network could re-admit `GH_TOKEN` to every
  // subprocess; fetchRunContext drops it (see sanitizeRepoSettings).

  // resolve payload to determine shell permission. The org's Cloud "required
  // controls" policy (org-scoped, from run-context) is merged into the gate here.
  // A MEMBER or COLLABORATOR label is not write access (a read-only org member has it),
  // so the comment's or change's author is asked for their real permission first.
  const collaboratorPermission = await lookupTriggererPermission(initialOctokit, runContext.repo);
  const resolve = () =>
    resolvePayload(
      resolvedPromptInput,
      runContext.repoSettings,
      runContext.requiredControls,
      runContext.moduleCredentials,
      collaboratorPermission,
      runContext.moduleCatalogue,
    );
  // resolving reads `.arkwarden.yml` at the base ref, which may have to be fetched first. The
  // checkout's own credential is tried alone: adding the job token to it makes git send two
  // Authorization headers, which GitHub refuses. A private repository checked out without one and
  // no GH_TOKEN has no credential at all, so only then is it resolved again with the job token,
  // which is removed at once, before any shell or scanner runs.
  let payload: ResolvedPayload;
  try {
    payload = resolve();
  } catch (error) {
    if (!(error instanceof BaseRefUnavailableError)) throw error;
    setEnvVar(BASE_FETCH_TOKEN_ENV, jobToken);
    try {
      payload = resolve();
    } finally {
      unsetEnvVar(BASE_FETCH_TOKEN_ENV);
    }
  }
  if (runContext.moduleCatalogue && payload.moduleCatalogue === runContext.moduleCatalogue) {
    log.info("» approved modules: using the list your organisation keeps in the Cloud");
  }
  toolState.model = payload.model;
  // what the run's annotations, job summary, log and review show of its findings (`details`):
  // under `auto` a public repository, or one whose visibility nobody states, names only what a
  // base comparison shows the pull request introduced; `counts` always counts and `full` always
  // names them
  const visibility = resolveRepositoryVisibility({
    eventPath: liveEnv().GITHUB_EVENT_PATH,
    repository: runContext.repo.data,
  });
  // whether a run with no model key of its own may fall back to the free hosted model: a public
  // repository with no Cloud connection yes, a private (or unknown) or Cloud-connected one only
  // when the workflow set `allow_free_model`
  toolState.freeModelPolicy = decideFreeModelPolicy({
    allow: payload.allowFreeModel,
    visibility,
    cloudConnected: isCloudConnected({
      runToken: runContext.apiToken,
      apiTokenInput: payload.cloudApiToken,
      cloudUnreachable: runContext.cloudUnreachable,
    }),
  });
  const disclosure = decideFindingDetails(toolState, visibility, payload.details);
  if (disclosure !== "all") {
    const what =
      disclosure === "introduced"
        ? "named only where a base comparison shows the pull request introduced them, counted elsewhere"
        : "counted, not named";
    log.info(
      `» findings: ${what} in annotations, the job summary, the log and the review (${visibility ?? "unknown"} repository, \`details: ${payload.details}\`; \`details: full\` lists them)`,
    );
  }
  // an ${IMPORT_HANDOFF_LABEL} is verified against GitHub and the checkout before anything else
  // runs: the PR must be open, in this repository, and on the branch the workflow was handed.
  // From here its PR number is where the run reports (a no-op, a failure) and what the stacked
  // PR links.
  if (payload.importHandoff) {
    await verifyImportHandoff({
      octokit: initialOctokit,
      owner: runContext.repo.owner,
      repo: runContext.repo.name,
      handoff: payload.importHandoff,
      readCheckout: () => readCheckoutFacts(payload.cwd),
    });
    toolState.issueNumber = payload.importHandoff.pr;
    log.info(
      `» ${IMPORT_HANDOFF_LABEL}: stacking on #${payload.importHandoff.pr} (${payload.importHandoff.branch}), stage ${payload.importHandoff.stage}`,
    );
  }
  // the sandboxed shell's network policy, before any shell or lifecycle hook runs.
  configureShellNetwork(payload.shellNetwork);
  // and the engine's own Terraform (init, validate, plan) runs in that same sandbox
  configureTerraformSandbox(payload.toolsNetwork);
  // a fork's pull request (or a comment from a non-collaborator) puts code in the
  // tree that the engine must read but never execute: no terraform init/validate/plan.
  const untrusted = untrustedEventReason(payload);
  if (untrusted) markTreeUntrusted(untrusted);
  // a trigger written by somebody below write access is outsider text the run already holds
  markRunStartedByOutsider(toolState, payload);
  // and the pull request the event is about is the one a marked run may write to, not the first one it checks out
  bindTriggeringPull({ payload, toolState });
  // user-facing language for the fixed comment/footer chrome — mirrored onto the
  // tool state so surfaces that only hold a ToolState (errorReport) localize too.
  toolState.language = payload.language;
  if (payload.event.trigger === "pull_request_synchronize") {
    toolState.beforeSha = payload.event.before_sha;
  }

  // Seed the scan session with the three fleet-derived libraries Cloud sends down
  // in the run context (proven fixes, noise profile, proven transforms). Which of
  // them is opt-in and why lives with the code that reads them.
  seedScanSessionLibraries({ toolState, payload, runContext });

  // A pinned Terraform review of a native pull request may need no agent at all: a
  // draft or a diff with no Terraform is skipped, a fork is scanned without a model,
  // and `@arkwarden apply` commits suggestions with no model call. The OpenCode CLI
  // is a download of well over a hundred megabytes, so those runs, which are meant
  // to finish in seconds, do not install it. Every other run needs it for BYOK
  // model introspection whichever harness then runs.
  const reviewEntry = classifyReviewEntry(payload);
  const runsAnAgent = reviewEntry.kind === "none" || reviewEntry.kind === "review";
  // an agent that can write the checkout makes the scanners that read its config run sandboxed
  if (runsAnAgent) markTreeWritableDuringRun();
  let authorizedModels = new Set<string>();
  if (runsAnAgent) {
    // The baseline→Codex-auth→authorized ordering is owned by captureModelAuthority;
    // the returned set feeds resolveRunModel. (The install is fs-cached, so the
    // duplicate call inside the opencode agent's run() is a no-op.)
    const opencodeCliPath = await agents.opencode.install();
    authorizedModels = captureModelAuthority(opencodeCliPath);
  } else {
    log.debug(`» no model runs for this event (${reviewEntry.kind}); not installing the agent CLI`);
  }

  return { timer, toolState, payload, runContext, authorizedModels, reviewEntry, usageSummaryPath };
}
