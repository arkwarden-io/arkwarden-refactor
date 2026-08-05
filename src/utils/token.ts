import assert from "node:assert/strict";
import * as core from "@actions/core";
import type { PushPermission } from "#app/external";
import { log } from "#app/utils/cli";
import { onExitSignal } from "#app/utils/exitHandler";
import {
  acquireNewToken,
  type OidcCreds,
  readOidcCreds,
} from "#app/utils/github";
import { isGitHubActions } from "#app/utils/globals";
import { stashKeylessOidcCreds } from "#app/utils/keylessOidc";

// re-export for `infraweaver gha token` subcommand
export {
  acquireNewToken as acquireInstallationToken,
  revokeGitHubInstallationToken as revokeInstallationToken,
};

// store MCP token in memory for getGitHubInstallationToken()
let mcpTokenValue: string | undefined;

// single-flight refresher for the MCP installation token, installed by
// resolveTokens when OIDC re-minting is possible. createOctokit calls it on a
// 401 to swap in a fresh token mid-run (pullfrog #891). undefined off-CI, on the
// external-GH_TOKEN path, or once tokens are disposed.
let refreshMcpTokenFn: ((stale: string) => Promise<string>) | undefined;

/** The live MCP-token refresher (see {@link refreshMcpTokenFn}), or undefined
 *  when re-minting isn't possible. Passed into `createOctokit` as `refreshAuth`. */
export function getMcpTokenRefresh():
  | ((stale: string) => Promise<string>)
  | undefined {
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
  const fallbackToken = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (fallbackToken) {
    return fallbackToken;
  }

  throw new Error("token input is required");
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
};

/**
 * resolve tokens for the action run.
 *
 * creates two separate tokens:
 * - gitToken: contents permission based on `push` setting (assumed exfiltratable)
 *   - push: enabled → contents:write (can push)
 *   - push: disabled → contents:read (read-only)
 * - mcpToken: full installation token - used for GitHub API calls in MCP tools (not exfiltratable)
 *
 * security-conscious users can pass their own token via GH_TOKEN env var or inputs.token.
 */
export async function resolveTokens(
  params: ResolveTokensParams,
): Promise<TokenRef> {
  assert(!mcpTokenValue, "tokens are already resolved");

  const externalToken = process.env.GH_TOKEN;

  // external token takes precedence - use for both git and MCP
  if (externalToken) {
    mcpTokenValue = externalToken;

    if (isGitHubActions) {
      core.setSecret(externalToken);
    }

    log.info("» using external GH_TOKEN for both git and MCP");

    return {
      gitToken: externalToken,
      mcpToken: externalToken,
      async [Symbol.asyncDispose]() {
        mcpTokenValue = undefined;
        // GH_TOKEN isn't acquired here, so it's not revoked here either
      },
    };
  }

  // create git token based on push permission (assumed exfiltratable)
  // disabled = read-only, restricted/enabled = write (MCP tools enforce branch restrictions)
  // workflows permission is write-only in the API, so only requested when pushing is allowed
  const gitPermissions =
    params.push === "disabled"
      ? { contents: "read" as const }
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
  const mcpPermissions = {
    contents: "write",
    pull_requests: "write",
    issues: "write",
    checks: "read",
    actions: "read",
  } as const;
  let currentMcpToken = await acquireNewToken({ permissions: mcpPermissions });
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
  let gitRefreshPromise: Promise<string> | undefined;
  const refreshGitToken = oidc
    ? (stale: string): Promise<string> => {
        assert(mcpTokenValue, "tokens already disposed");
        if (stale !== currentGitToken) return Promise.resolve(currentGitToken);
        gitRefreshPromise ??= acquireNewToken({
          permissions: gitPermissions,
          oidc,
        })
          .then((fresh) => {
            if (isGitHubActions) core.setSecret(fresh);
            const superseded = currentGitToken;
            currentGitToken = fresh;
            void revokeGitHubInstallationToken(superseded);
            log.warning(
              "» GitHub rejected the git token; re-acquired a fresh installation token",
            );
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
          .then((fresh) => {
            if (isGitHubActions) core.setSecret(fresh);
            const superseded = currentMcpToken;
            currentMcpToken = fresh;
            mcpTokenValue = fresh;
            void revokeGitHubInstallationToken(superseded);
            log.warning(
              "» GitHub rejected the MCP token; re-acquired a fresh installation token",
            );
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
      mcpTokenValue = undefined;
      refreshMcpTokenFn = undefined;
      // revoke the freshest tokens (a re-mint already revoked any superseded one)
      await Promise.all([
        revokeGitHubInstallationToken(currentGitToken),
        revokeGitHubInstallationToken(currentMcpToken),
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

export async function revokeGitHubInstallationToken(
  token: string,
): Promise<void> {
  const apiUrl = process.env.GITHUB_API_URL || "https://api.github.com";

  try {
    await fetch(`${apiUrl}/installation/token`, {
      method: "DELETE",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(10_000),
    });
    log.debug("» installation token revoked");
  } catch (error) {
    log.info(
      `Failed to revoke installation token: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
