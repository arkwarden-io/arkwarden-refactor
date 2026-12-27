import assert from "node:assert/strict";
import * as core from "@actions/core";
import { errorMessage } from "@arkwarden/core/errors";
import { onExitSignal } from "@arkwarden/sandbox/exitHandler";
import { Octokit } from "@octokit/rest";
import type { PushPermission } from "#app/external";
import { NON_COMMITTING_MODES } from "#app/modes";
import { log } from "#app/utils/cli";
import { stashKeylessOidcCreds } from "#app/utils/cloud/keylessOidc";
import { runTokenClaimRedeemed } from "#app/utils/cloud/runTokenClaim";
import { releaseCloudCredential, withholdFromCloud } from "#app/utils/cloud/withheldCredentials";
import { acquireNewToken, type OidcCreds, readOidcCreds } from "#app/utils/github/github";
import { isWriteRefusal } from "#app/utils/github/writeRefusal";
import { isGitHubActions } from "#app/utils/globals";
import { runnerEnv } from "#app/utils/processEnv";
import { settleWithin } from "#app/utils/settleWithin";

// re-export for `arkwarden-refactor gha token` subcommand
export {
  acquireNewToken as acquireInstallationToken,
  revokeGitHubInstallationToken as revokeInstallationToken,
};

/** how long disposal waits for a re-mint that is still in flight; a cancelled job is killed within seconds. */
const DISPOSE_REFRESH_WAIT_MS = 5_000;

// store MCP token in memory for getGitHubInstallationToken()
let mcpTokenValue: string | undefined;

// single-flight refresher for the MCP installation token, installed by
// resolveTokens when OIDC re-minting is possible. createOctokit calls it on a
// 401 to swap in a fresh token mid-run (pullfrog #891). undefined off-CI, on the
// external-GH_TOKEN path, or once tokens are disposed.
let refreshMcpTokenFn: ((stale: string) => Promise<string>) | undefined;

/** The live MCP-token refresher (see {@link refreshMcpTokenFn}), or undefined
 *  when re-minting isn't possible. Passed into `createOctokit` as `refreshAuth`. */
export function getMcpTokenRefresh(): ((stale: string) => Promise<string>) | undefined {
  return refreshMcpTokenFn;
}

/**
 * get the job-scoped token from action input.
 * this token has permissions defined by the workflow's permissions block.
 *
 * fallback order:
 * 1. INPUT_TOKEN (from workflow `with: token:`)
 * 2. GH_TOKEN (external token override)
 * 3. GITHUB_TOKEN (pre-acquired in tests or from GHA env)
 */
export function getJobToken(): string {
  const inputToken = core.getInput("token");
  if (inputToken) {
    return inputToken;
  }

  // fallback for test environment and local dev
  const fallbackToken = runnerEnv.GH_TOKEN || runnerEnv.GITHUB_TOKEN;
  if (fallbackToken) {
    return fallbackToken;
  }

  throw new Error("token input is required");
}

/** a token exchange the server answered with a 4xx other than a rate limit: the request was refused, not lost. */
function isPermissionRejection(error: unknown): boolean {
  // a refusal of write permissions for the event or the branch does not depend on `statuses`: retrying without
  // it cannot help, and the "does not grant statuses" warning would send the reader the wrong way
  if (error instanceof Error && isWriteRefusal(error.message)) return false;
  const status = (error as { status?: unknown } | null)?.status;
  return (
    error instanceof Error &&
    error.name === "TokenExchangeError" &&
    typeof status === "number" &&
    status >= 400 &&
    status < 500 &&
    status !== 429
  );
}

/** the workflow's job token, or undefined when none is available (never throws). */
function jobTokenIfAny(): string | undefined {
  try {
    return getJobToken();
  } catch {
    return undefined;
  }
}

export type TokenRef = {
  /** Read live via the getter below: after a mid-run re-mint (`refreshGitToken`
   *  recovers an auth-class push 401 with a fresh token, revoking the old one),
   *  this reflects the CURRENT git token. Push-class tools (push_branch,
   *  push_tags, delete_branch, git_fetch) that read it per call therefore never
   *  reuse a stale/revoked snapshot. Mirrors the `getMcpTokenRefresh` /
   *  `githubInstallationToken` live-getter pattern (pullfrog #891/#964). */
  gitToken: string;
  mcpToken: string;
  /** single-flight re-mint of the git token, threaded into pushWithRetry so an
   *  auth-class push 401 can recover with a fresh token (pullfrog #972). undefined
   *  when re-minting isn't possible (off-CI or external GH_TOKEN). */
  refreshGitToken?: (stale: string) => Promise<string>;
  [Symbol.asyncDispose]: () => Promise<void>;
};

type ResolveTokensParams = {
  push: PushPermission;
  /**
   * The mode the workflow pinned. A read-only one (`nonCommitting`) is given no code write.
   * Unset, the agent picks the mode later, possibly one that writes, so it keeps the write.
   */
  mode?: string | undefined;
  /** `@arkwarden apply`: commits suggestions through the API, in a review mode. */
  apply?: boolean;
  /**
   * Whether the git token may carry the `workflows` permission (default true). It is the
   * permission that lets a push touch `.github/workflows`, so it is withheld from a run
   * whose thread an outsider wrote, and from one whose operator did not name a workflow path in
   * `allowed_paths`: the agent's git credential must not be able to plant a workflow that runs
   * with the repository's secrets.
   */
  workflows?: boolean;
};

/**
 * resolve tokens for the action run.
 *
 * creates two separate tokens. Each asks for `contents: write` only when the run can write code:
 * a pinned read-only mode or `push: disabled` gets `contents: read`.
 * - gitToken: git operations (assumed exfiltratable), contents (and workflows) only
 * - mcpToken: GitHub API calls in MCP tools (not exfiltratable). `@arkwarden apply` commits
 *   with it, so that keeps `contents: write`.
 *
 * security-conscious users can pass their own token via GH_TOKEN env var or inputs.token.
 */
export async function resolveTokens(params: ResolveTokensParams): Promise<TokenRef> {
  assert(!mcpTokenValue, "tokens are already resolved");

  const externalToken = runnerEnv.GH_TOKEN;

  // external token takes precedence - use for both git and MCP
  if (externalToken) {
    mcpTokenValue = externalToken;
    // the user supplied this to keep ArkWarden out of their GitHub trust path
    withholdFromCloud(externalToken);

    if (isGitHubActions) {
      core.setSecret(externalToken);
    }

    log.info("» using external GH_TOKEN for both git and MCP");

    return {
      gitToken: externalToken,
      mcpToken: externalToken,
      async [Symbol.asyncDispose]() {
        mcpTokenValue = undefined;
        releaseCloudCredential(externalToken);
        // GH_TOKEN isn't acquired here, so it's not revoked here either
      },
    };
  }

  // No OIDC identity left in this process, and the workflow has said why: it passed the
  // `claim:<id>` the identity job returned as `api_token`, which this process redeemed
  // for its run token. That is the split-job form: the job used its `id-token: write` only
  // to prove it is part of the run when redeeming, and the redemption dropped the OIDC
  // request variables, so this job, the one that runs the model, cannot mint an
  // installation token (or any other). The run then acts as the workflow's own GITHUB_TOKEN,
  // whose reach is what the workflow's `permissions:` grant.
  //
  // Only a redeemed claim takes this path. An org token in `api_token`, or a job that
  // simply forgot `id-token: write`, still fails below with the instructions to add
  // it, rather than quietly running on a token nobody chose for the agent.
  //
  // The job token cannot be narrowed, and the git credential is one the agent can
  // reach, so `push: disabled` is refused here instead of honoured: handing a token
  // that may carry `contents: write` to a run that was told it cannot push would
  // make the setting a lie. Such a run supplies a read-only `GH_TOKEN` (handled above)
  // or keeps `id-token` in the job.
  if (isGitHubActions && !readOidcCreds() && runTokenClaimRedeemed()) {
    const jobToken = jobTokenIfAny();
    if (jobToken) {
      if (params.push === "disabled") {
        throw new Error(
          "push: disabled cannot run without id-token: the job's GITHUB_TOKEN cannot be narrowed to read-only, " +
            "and the agent-visible git credential would hold it. Set GH_TOKEN to a read-only token, " +
            "or grant this job id-token: write so a read-only installation token can be minted.",
        );
      }
      core.setSecret(jobToken);
      mcpTokenValue = jobToken;
      // the workflow's own token goes to GitHub only, never to Cloud
      withholdFromCloud(jobToken);
      log.info(
        "» no id-token permission in this job: acting as the workflow's GITHUB_TOKEN for both git and MCP (its permissions apply; pull requests it opens do not trigger workflows)",
      );
      return {
        gitToken: jobToken,
        mcpToken: jobToken,
        async [Symbol.asyncDispose]() {
          mcpTokenValue = undefined;
          releaseCloudCredential(jobToken);
          // the job token is not ours to revoke
        },
      };
    }
  }

  // create git token (assumed exfiltratable): write only when the run can push
  // (MCP tools enforce branch restrictions under `restricted`)
  // workflows permission is write-only in the API, so only requested when pushing is allowed
  const canPush = params.push !== "disabled" && !NON_COMMITTING_MODES.has(params.mode ?? "");
  const gitPermissions = !canPush
    ? { contents: "read" as const }
    : params.workflows === false
      ? { contents: "write" as const }
      : { contents: "write" as const, workflows: "write" as const };
  let currentGitToken = await acquireNewToken({ permissions: gitPermissions });
  if (isGitHubActions) {
    core.setSecret(currentGitToken);
  }
  log.info(
    `» acquired git token (${Object.entries(gitPermissions)
      .map((e) => e.join(":"))
      .join(", ")})`,
  );

  // MCP token scoped to only what MCP tools actually need.
  // not exfiltratable (only accessible via MCP tools), but scoped as defense-in-depth
  // so even a compromised tool context can't touch secrets, admin, etc.
  //
  // `statuses: read` is what lets the CI reads see commit statuses (Terraform Cloud, Atlantis,
  // Spacelift and Azure Pipelines post those, not check runs). An installation whose app has
  // not been granted it refuses the mint with a 4xx, which must not stop the run: the token is
  // minted again without it and the CI read says what it could not see.
  const baseMcpPermissions = {
    contents: canPush || params.apply ? ("write" as const) : ("read" as const),
    pull_requests: "write",
    issues: "write",
    checks: "read",
    actions: "read",
  } as const;
  let mcpPermissions: typeof baseMcpPermissions & { statuses?: "read" } = {
    ...baseMcpPermissions,
    statuses: "read",
  };
  let currentMcpToken: string;
  try {
    currentMcpToken = await acquireNewToken({ permissions: mcpPermissions });
  } catch (error) {
    if (!isPermissionRejection(error)) throw error;
    log.warning(
      "» the GitHub App installation does not grant statuses: read; commit statuses from external CI will not be visible. Grant it to the app (and add `statuses: read` to the workflow's `permissions:`) to see them.",
    );
    mcpPermissions = baseMcpPermissions;
    currentMcpToken = await acquireNewToken({ permissions: mcpPermissions });
  }
  if (isGitHubActions) {
    core.setSecret(currentMcpToken);
  }
  log.info(
    `» acquired scoped MCP token (${Object.entries(mcpPermissions)
      .map((e) => e.join(":"))
      .join(", ")})`,
  );

  mcpTokenValue = currentMcpToken;

  // Stash the OIDC creds NOW — resolveTokens runs before main.ts scrubs the
  // ACTIONS_ID_TOKEN_REQUEST_* env vars (in every shell mode), so without this the
  // refreshers below couldn't re-mint mid-run. undefined off-CI (local GitHub-App
  // path) → no refresher, which is fine: re-mint is a CI replication-lag cure.
  const oidc: OidcCreds | undefined = readOidcCreds();
  // Feed the same snapshot to keyless (Sigstore) evidence signing, which runs
  // later in the agent loop after these env vars are scrubbed. No-op off-CI.
  stashKeylessOidcCreds(oidc);

  // Single-flight re-minters (pullfrog #891/#972). Each coalesces concurrent
  // callers on the same stale token: a caller holding an already-superseded token
  // gets the current one without minting, and only the first caller of a given
  // stale token triggers acquireNewToken. The memo clears in `finally` so a
  // transient mint failure doesn't permanently poison the run.
  //
  // A mint can still be waiting on the server when the run disposes its tokens. What it brings
  // back is then revoked at once and never stored: nothing would revoke it later.
  let disposed = false;
  const refuseAfterDispose = async (fresh: string): Promise<void> => {
    if (!disposed) return;
    await revokeGitHubInstallationToken(fresh);
    throw new Error("tokens already disposed");
  };
  let gitRefreshPromise: Promise<string> | undefined;
  const refreshGitToken = oidc
    ? (stale: string): Promise<string> => {
        assert(mcpTokenValue, "tokens already disposed");
        if (stale !== currentGitToken) return Promise.resolve(currentGitToken);
        gitRefreshPromise ??= acquireNewToken({
          permissions: gitPermissions,
          oidc,
        })
          .then(async (fresh) => {
            if (isGitHubActions) core.setSecret(fresh);
            await refuseAfterDispose(fresh);
            const superseded = currentGitToken;
            currentGitToken = fresh;
            void revokeGitHubInstallationToken(superseded);
            log.warning("» GitHub rejected the git token; re-acquired a fresh installation token");
            return fresh;
          })
          .finally(() => {
            gitRefreshPromise = undefined;
          });
        return gitRefreshPromise;
      }
    : undefined;

  let mcpRefreshPromise: Promise<string> | undefined;
  refreshMcpTokenFn = oidc
    ? (stale: string): Promise<string> => {
        assert(mcpTokenValue, "tokens already disposed");
        if (stale !== currentMcpToken) return Promise.resolve(currentMcpToken);
        mcpRefreshPromise ??= acquireNewToken({
          permissions: mcpPermissions,
          oidc,
        })
          .then(async (fresh) => {
            if (isGitHubActions) core.setSecret(fresh);
            await refuseAfterDispose(fresh);
            const superseded = currentMcpToken;
            currentMcpToken = fresh;
            mcpTokenValue = fresh;
            void revokeGitHubInstallationToken(superseded);
            log.warning("» GitHub rejected the MCP token; re-acquired a fresh installation token");
            return fresh;
          })
          .finally(() => {
            mcpRefreshPromise = undefined;
          });
        return mcpRefreshPromise;
      }
    : undefined;

  let disposingRef: PromiseWithResolvers<void> | undefined;

  const dispose = async () => {
    if (disposingRef) {
      // this can happen if the signal arrives when disposing tokens
      // we make sure to wait for the current dispose to complete
      return disposingRef.promise;
    }
    disposingRef = Promise.withResolvers();
    try {
      disposed = true;
      mcpTokenValue = undefined;
      refreshMcpTokenFn = undefined;
      // revoke the freshest tokens (a re-mint already revoked any superseded one), and give a
      // re-mint still in flight a moment to land and revoke its own: the process may exit next
      await Promise.all([
        revokeGitHubInstallationToken(currentGitToken),
        revokeGitHubInstallationToken(currentMcpToken),
        settleWithin([gitRefreshPromise, mcpRefreshPromise], DISPOSE_REFRESH_WAIT_MS),
      ]);
    } finally {
      removeSignalHandler();
      disposingRef.resolve();
      disposingRef = undefined;
    }
  };

  const removeSignalHandler = onExitSignal(dispose);

  return {
    // live getter (not a captured value): a mid-run re-mint advances
    // `currentGitToken` and revokes the prior one, so any consumer that reads
    // `tokenRef.gitToken` per call always sees the fresh token. see #964.
    get gitToken() {
      return currentGitToken;
    },
    mcpToken: currentMcpToken,
    ...(refreshGitToken ? { refreshGitToken } : {}),
    [Symbol.asyncDispose]: dispose,
  };
}

/**
 * get the MCP token from memory.
 * this is the token used for GitHub API calls in MCP tools.
 */
export function getGitHubInstallationToken(): string {
  assert(mcpTokenValue, "tokens not set. call resolveTokens first.");
  return mcpTokenValue;
}

export async function revokeGitHubInstallationToken(token: string): Promise<void> {
  try {
    await new Octokit({
      auth: token,
      baseUrl: runnerEnv.GITHUB_API_URL || "https://api.github.com",
      request: { signal: AbortSignal.timeout(10_000) },
    }).rest.apps.revokeInstallationAccessToken();
    log.debug("» installation token revoked");
  } catch (error) {
    log.info(`Failed to revoke installation token: ${errorMessage(error)}`);
  }
}
