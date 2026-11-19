import { resolveGit } from "@infraweaver-io/ci/gitAuth";
import { Timer } from "@infraweaver-io/core/timer";
import { onExitSignal } from "@infraweaver-io/sandbox/exitHandler";
import { agents } from "#app/agents/index";
import { markTreeUntrusted, untrustedEventReason } from "#app/mcp/terraform/treeTrust";
import { initToolState, type ToolState } from "#app/toolState";
import { captureModelAuthority } from "#app/utils/agent/modelResolver";
import { log } from "#app/utils/cli";
import type { RunContextData } from "#app/utils/cloud/runContextData";
import { resolveRunContextData } from "#app/utils/cloud/runContextData";
import { seedScanSessionLibraries } from "#app/utils/cloud/scanSessionSeed";
import { applyOverrides } from "#app/utils/config/overrides";
import {
  type ResolvedPayload,
  resolvePayload,
  resolvePromptInput,
} from "#app/utils/config/payload";
import { createOctokit, writeGitHubUsageSummaryToFile } from "#app/utils/github/github";
import { getJobToken } from "#app/utils/github/token";
import { normalizeEnv } from "#app/utils/normalizeEnv";
import { pinTrustedGit } from "#app/utils/run/lifecycle";
import { createTempDirectory } from "#app/utils/setup/setup";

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
  /** BYOK model authority captured off the installed OpenCode CLI. Feeds `resolveRunModel`. */
  authorizedModels: Set<string>;
  /** Set when the worker asked for a usage summary file; `main()`'s `finally` writes it. */
  usageSummaryPath: string | undefined;
};

export async function prepareRuntime(): Promise<RuntimePreparation> {
  // normalize env var names to uppercase (handles case-insensitive workflow files)
  normalizeEnv();

  // apply caller-supplied env overrides — JSON object forwarded as the
  // UNSAFE_OVERRIDES env var (NOT a `with:` input). gated by `actions:write`
  // on the repo and refuses integrity-critical names; see utils/overrides.ts
  // for the deny-list, its threat model and its usage.
  // the `unsafe` prefix is intentional: GH echoes the env-block value in the
  // step-header log, so the raw JSON is visible to anyone with `actions:read`.
  const overridesRaw = process.env.UNSAFE_OVERRIDES ?? "";
  if (overridesRaw.trim()) {
    const result = applyOverrides({ raw: overridesRaw, env: process.env });
    if (result.applied.length > 0) {
      log.info(`» applied ${result.applied.length} env override(s): ${result.applied.join(", ")}`);
    }
    if (result.denied.length > 0) {
      log.warning(
        `» refused to override ${result.denied.length} protected env var(s): ${result.denied.join(", ")}`,
      );
    }
  }

  // write usage summary on SIGINT/SIGTERM so the worker can read it after sandbox.exec
  const usageSummaryPath = process.env.INFRAWEAVER_USAGE_SUMMARY_PATH;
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
  // Called for its side effect: `createTempDirectory()` sets INFRAWEAVER_TEMP_DIR,
  // which `installFromNpmTarball` reads when the opencode CLI install runs below
  // for BYOK introspection, and which agent + mcp server setup further down also
  // consume. The returned path isn't needed directly here. Hoisted above the
  // run-context fetch because the install started below needs it set.
  createTempDirectory();

  // Start the OpenCode install WITHOUT awaiting it. It is a multi-megabyte
  // download plus an extract and an `npm install`; the run-context fetch is a
  // Cloud round-trip. Neither reads anything the other produces, so running them
  // one after the other spent the whole of the shorter one idle.
  //
  // The awaits below are ordered run-context FIRST so failures still surface in
  // the order they used to: a Cloud outage must not be reported as an install
  // problem because the install happened to reject a moment sooner. The bare
  // `.catch` is what makes that safe — without a handler attached at creation, an
  // install rejection during the await below is an unhandled rejection; the real
  // rejection is still delivered to the `await`, since a promise may carry more
  // than one handler.
  const opencodeInstall = agents.opencode.install();
  opencodeInstall.catch(() => {});

  const runContext = await resolveRunContextData({ octokit: initialOctokit, token: jobToken });
  timer.checkpoint("runContextData");

  // ...then capture the BYOK model authority. The baseline→Codex-auth→authorized
  // ordering that used to live inline here is owned by captureModelAuthority; the
  // returned set feeds resolveRunModel. (The install is fs-cached, so the
  // duplicate call inside the opencode agent's run() is a no-op.)
  const opencodeCliPath = await opencodeInstall;
  const authorizedModels = captureModelAuthority(opencodeCliPath);

  // NOTE: no env allowlist from the run-context. It overrides the sensitive-name
  // deny, so a response from the network could re-admit `GH_TOKEN` to every
  // subprocess; fetchRunContext drops it (see sanitizeRepoSettings).

  // resolve payload to determine shell permission. The org's Cloud "required
  // controls" policy (org-scoped, from run-context) is merged into the gate here.
  const payload = resolvePayload(
    resolvedPromptInput,
    runContext.repoSettings,
    runContext.requiredControls,
    runContext.moduleCredentials,
  );
  toolState.model = payload.model;
  // a fork's pull request (or a comment from a non-collaborator) puts code in the
  // tree that the engine must read but never execute: no terraform init/validate/plan.
  const untrusted = untrustedEventReason(payload);
  if (untrusted) markTreeUntrusted(untrusted);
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

  return { timer, toolState, payload, runContext, authorizedModels, usageSummaryPath };
}
