import { rename } from "node:fs/promises";
import { dirname } from "node:path";
import * as core from "@actions/core";
import { errorMessage } from "@arkwarden/core/errors";
import { parseRetryAfter, retry } from "@arkwarden/core/retry";
import { writeToolOutputFile } from "@arkwarden/sandbox/seal";
import { createAppAuth } from "@octokit/auth-app";
import { throttling } from "@octokit/plugin-throttling";
import { Octokit } from "@octokit/rest";
import { DOC_LINKS, PRODUCT_NAME, PRODUCT_SLUG } from "#app/brand";
import { apiFetch } from "#app/utils/cloud/apiFetch";
import { cloudOidcAudience } from "#app/utils/cloud/apiUrl";
import { DEFAULT_CLOUD_TIMEOUT_MS } from "#app/utils/cloud/cloudFetchCore";
import {
  WRITE_PERMISSIONS_REF_REFUSED_CODE,
  WRITE_PERMISSIONS_REFUSED_CODE,
  WRITE_TOKENS_NOT_ENABLED_CODE,
} from "#app/utils/github/writeRefusal";
import { heldOidcCreds, type OidcCreds } from "#app/utils/oidcHandoff";
import { runnerEnv, setEnvVar } from "#app/utils/processEnv";
import { STARTUP_RETRY_DELAYS_MS } from "#app/utils/startupRetry";

export type { OidcCreds };

function isObject(value: unknown) {
  return typeof value === "object" && value !== null;
}

// we don't get access to the actual class from @octokit/rest
// it's reachable from @octokit/request-error but we'd have to add a dependency on it
// and it would pose a risk of accidentally pulling a different version of that class (node_modules dep graphs ❤️)
// so it's safer to ducktype this
interface OctokitResponseShim {
  headers: Record<string, string | number | undefined>;
}

interface InstallationToken {
  token: string;
  expires_at: string;
  installation_id: number;
  repository: string;
  ref: string;
  runner_environment: string;
  owner?: string;
}

function isOIDCAvailable(): boolean {
  // OIDC needs both request credentials (only in real GitHub Actions with the id-token permission)
  return readOidcCreds() !== undefined;
}

/**
 * The GHA OIDC request creds this process may use: the copy a re-exec handed it in memory
 * (`entry.ts` starts the run without the variables, see `utils/oidcHandoff`), else the
 * environment's. Returns undefined off-CI or once they have been dropped. Call this BEFORE
 * main.ts drops them so a mid-run token re-mint can still fetch a fresh OIDC JWT afterwards.
 */
export function readOidcCreds(): OidcCreds | undefined {
  const handedOff = heldOidcCreds();
  if (handedOff) return handedOff;
  const requestUrl = runnerEnv.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = runnerEnv.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  return requestUrl && requestToken ? { requestUrl, requestToken } : undefined;
}

/**
 * This job's GitHub OIDC token for `audience`, minted with {@link readOidcCreds} — the
 * replacement for `core.getIDToken`, which reads only the environment and so cannot see the
 * credentials a re-exec keeps out of it. Masks the token. Throws when the job holds no
 * credentials (no `id-token: write`, or they have been dropped); retries a transient failure.
 */
export async function mintOidcToken(audience: string): Promise<string> {
  const creds = readOidcCreds();
  if (!creds) {
    throw new Error(
      "no GitHub OIDC request credentials: the job needs `permissions: id-token: write`",
    );
  }
  const token = await retry(() => fetchOidcIdToken(creds, audience), {
    delaysMs: [500, 2000, 5000],
    shouldRetry: isRetryableOidcFailure,
    label: "OIDC token request",
  });
  core.setSecret(token);
  return token;
}

/**
 * Fetch a fresh OIDC JWT from the GHA token service using stashed creds — the
 * env-independent equivalent of `core.getIDToken(audience)` (same
 * `${url}&audience=` shape + bearer request token). Lets a re-mint succeed after
 * the ACTIONS_ID_TOKEN_REQUEST_* env vars `core.getIDToken` reads are scrubbed.
 */
/** The token service's refusal: the status, and the `Retry-After` it asked us to wait, which `retry` honours. */
class OidcTokenRequestError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | undefined;

  constructor(status: number, statusText: string, retryAfterMs: number | undefined) {
    super(`OIDC token request failed: ${status} ${statusText}`);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Is a failed OIDC token request worth asking again? A 4xx is the token service refusing this
 * job, and asking again will not change that, except 408 (request timeout) and 429 (rate
 * limited), which say "not now". 5xx and a request that never got an answer are transient too.
 */
export function isRetryableOidcFailure(error: unknown): boolean {
  if (error instanceof OidcTokenRequestError) {
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  return !(error instanceof Error && /OIDC token request failed: 4\d\d/.test(error.message));
}

export async function fetchOidcIdToken(creds: OidcCreds, audience: string): Promise<string> {
  const res = await fetch(`${creds.requestUrl}&audience=${encodeURIComponent(audience)}`, {
    headers: {
      Authorization: `Bearer ${creds.requestToken}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new OidcTokenRequestError(
      res.status,
      res.statusText,
      parseRetryAfter(res.headers.get("retry-after")),
    );
  }
  const body = (await res.json()) as { value?: unknown };
  if (typeof body.value !== "string" || !body.value) {
    throw new Error("OIDC token response missing 'value'");
  }
  return body.value;
}

type ReadWrite = "read" | "write";
type WriteOnly = "write";

/**
 * GitHub App installation access token permissions.
 * passed to `POST /app/installations/{id}/access_tokens` to scope the token.
 * fields and allowed values come from the `app-permissions` OpenAPI schema.
 * @see https://docs.github.com/en/rest/apps/installations#create-an-installation-access-token-for-an-app
 * @see https://github.com/github/rest-api-description — components.schemas.app-permissions
 */
type GitHubAppPermissions = {
  actions?: ReadWrite;
  artifact_metadata?: ReadWrite;
  attestations?: ReadWrite;
  checks?: ReadWrite;
  contents?: ReadWrite;
  deployments?: ReadWrite;
  discussions?: ReadWrite;
  issues?: ReadWrite;
  packages?: ReadWrite;
  pages?: ReadWrite;
  pull_requests?: ReadWrite;
  security_events?: ReadWrite;
  statuses?: ReadWrite;
  workflows?: WriteOnly;
};

// `OidcCreds`: the stashed GitHub Actions OIDC request credentials (`ACTIONS_ID_TOKEN_REQUEST_URL`
// + `_TOKEN`), re-exported above from `utils/oidcHandoff`. Captured by {@link readOidcCreds}
// so a mid-run token re-mint can fetch a fresh OIDC JWT after main.ts has dropped them
// (which it does in every shell mode).

type AcquireTokenOptions = {
  repos?: string[];
  permissions?: GitHubAppPermissions;
  /** when set, mint via OIDC using these stashed creds instead of reading the
   *  (possibly already-scrubbed) ACTIONS_ID_TOKEN_REQUEST_* env vars. */
  oidc?: OidcCreds;
};

/**
 * Thrown when our token-exchange endpoint returns a non-2xx response.
 * The retry policy in `acquireNewToken` looks for this concrete type to
 * skip retries — 4xx is terminal user state (not-installed, not-authorized)
 * and 5xx is rare enough that re-running the workflow is the right escape
 * hatch. Genuine network failures throw plain `Error` and stay retryable.
 */
class TokenExchangeError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "TokenExchangeError";
    this.status = status;
  }
}

/** the refusal said in terms of what happened and what to change, keeping the code for support and search. */
function writePermissionsRefusedMessage(): string {
  const event = runnerEnv.GITHUB_EVENT_NAME;
  return (
    `${WRITE_PERMISSIONS_REFUSED_CODE}: ${PRODUCT_NAME} Cloud will not mint a GitHub App installation token with write ` +
    `permissions (\`contents: write\`) for ${event ? `a \`${event}\`` : "this"} event, because anyone who can ` +
    "trigger it could otherwise push code with that token.\n" +
    "\n" +
    "to fix this, use one of:\n" +
    "  - the split-job form: an `identity` job that holds `id-token: write`, and a job that runs " +
    `${PRODUCT_NAME} with \`api_token: claim:<id>\` and acts as the workflow's GITHUB_TOKEN ` +
    "(see examples/terraform-code-review-cloud.yml). a single job with `id-token: write` " +
    "does not work on this event.\n" +
    "  - a GitHub token of your own: set `GH_TOKEN` (for a review, `contents: read` and " +
    "`pull-requests: write` is enough).\n" +
    "  - run the write-capable job on `push` or `workflow_dispatch` events instead."
  );
}

/** as above, for a run off the default branch: a different event does not help there. */
function writeRefRefusedMessage(): string {
  return (
    `${WRITE_PERMISSIONS_REF_REFUSED_CODE}: ${PRODUCT_NAME} Cloud only gives a GitHub App installation token with write ` +
    "permissions (`contents: write`) to a run on the repository's default branch.\n" +
    "\n" +
    "to fix this, use one of:\n" +
    "  - the split-job form: an `identity` job that holds `id-token: write`, and a job that runs " +
    `${PRODUCT_NAME} with \`api_token: claim:<id>\` and acts as the workflow's GITHUB_TOKEN ` +
    "(see examples/terraform-code-review-cloud.yml).\n" +
    "  - a GitHub token of your own: set `GH_TOKEN`."
  );
}

/** as above, for a repository that has not allowed write tokens: only an Admin in Cloud changes that. */
function writeTokensNotEnabledMessage(): string {
  const repo = runnerEnv.GITHUB_REPOSITORY || "this repository";
  return (
    `${WRITE_TOKENS_NOT_ENABLED_CODE}: ${PRODUCT_NAME} Cloud will not mint a GitHub App installation token with write ` +
    `permissions (\`contents: write\`) for ${repo}, because write tokens are off for it.\n` +
    "\n" +
    `to fix this, ask an Admin to turn on "Allow write tokens" on the repository's page in ${PRODUCT_NAME} Cloud, ` +
    "then run again. a repository Cloud does not list yet must be connected first."
  );
}

async function acquireTokenViaOIDC(opts?: AcquireTokenOptions): Promise<string> {
  const oidcToken = opts?.oidc
    ? await fetchOidcIdToken(opts.oidc, cloudOidcAudience())
    : await mintOidcToken(cloudOidcAudience());

  const repos = [...(opts?.repos ?? [])];
  const targetRepo = runnerEnv.GITHUB_REPOSITORY?.split("/")[1];
  if (targetRepo) {
    repos.push(targetRepo);
  }
  const reposParam = repos.length ? `?repos=${repos.join(",")}` : "";

  try {
    // no `signal`: apiFetch applies the cloud transport's default timeout
    const tokenResponse = await apiFetch({
      path: `/api/github/installation-token${reposParam}`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${oidcToken}`,
        "Content-Type": "application/json",
      },
      body: opts?.permissions ? JSON.stringify({ permissions: opts.permissions }) : undefined,
    });

    if (!tokenResponse.ok) {
      // prefer the server-side `error` field — it's the single source of
      // truth for the install URL (uses GITHUB_APP_INSTALL_URL, or the
      // slug from NEXT_PUBLIC_GITHUB_APP_SLUG, which vary per env). fall back
      // to a generic message if the body isn't JSON or has no `error` field.
      let serverMessage: string | undefined;
      try {
        const body = (await tokenResponse.json()) as { error?: unknown };
        if (typeof body.error === "string") serverMessage = body.error;
      } catch {
        // body wasn't JSON — fall through to the generic message
      }
      throw new TokenExchangeError(
        tokenResponse.status,
        serverMessage === WRITE_PERMISSIONS_REFUSED_CODE
          ? writePermissionsRefusedMessage()
          : serverMessage === WRITE_PERMISSIONS_REF_REFUSED_CODE
            ? writeRefRefusedMessage()
            : serverMessage === WRITE_TOKENS_NOT_ENABLED_CODE
              ? writeTokensNotEnabledMessage()
              : (serverMessage ??
                `Token exchange failed: ${tokenResponse.status} ${tokenResponse.statusText}`),
      );
    }

    const tokenData = (await tokenResponse.json()) as InstallationToken;
    return tokenData.token;
  } catch (error) {
    // the default timeout's AbortSignal.timeout() rejects with a TimeoutError;
    // the message carries "timed out" so acquireNewToken's retry policy matches it
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new Error(`Token exchange timed out after ${DEFAULT_CLOUD_TIMEOUT_MS}ms`);
    }
    throw error;
  }
}

/** every GitHub request is bounded, the way the cloud transport bounds its own. */
const GITHUB_REQUEST_TIMEOUT_MS = 30_000;

/** a fetch that gives up after {@link GITHUB_REQUEST_TIMEOUT_MS}, keeping any signal the caller passed. */
export function timeoutFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const timeout = AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return fetch(url, { ...init, signal });
}

// the local-dev App path talks to api.github.com directly
const appRequestDefaults = {
  userAgent: `${PRODUCT_NAME}-Installation-Token-Generator/1.0`,
  request: { fetch: timeoutFetch },
};

/** the longest rate-limit wait the run sleeps through; a longer one fails the call instead. */
const MAX_RATE_LIMIT_WAIT_SECONDS = 60;

const checkRepositoryAccess = async (
  token: string,
  repoOwner: string,
  repoName: string,
): Promise<boolean> => {
  try {
    const { data } = await new Octokit({ ...appRequestDefaults, auth: token }).request(
      "GET /installation/repositories",
    );

    const ownerLower = repoOwner.toLowerCase();
    const nameLower = repoName.toLowerCase();
    return data.repositories.some(
      (repo) =>
        repo.owner.login.toLowerCase() === ownerLower && repo.name.toLowerCase() === nameLower,
    );
  } catch {
    return false;
  }
};

const createInstallationToken = async (
  app: Octokit,
  installationId: number,
  permissions?: GitHubAppPermissions,
): Promise<string> => {
  const { token } = (await app.auth({ type: "installation", installationId, permissions })) as {
    token: string;
  };
  return token;
};

const findInstallationId = async (
  app: Octokit,
  repoOwner: string,
  repoName: string,
): Promise<number> => {
  // Ask GitHub directly first. `GET /repos/{owner}/{repo}/installation` answers
  // the exact question in ONE call, where the probe loop below costs two per
  // installation (mint a token, then list its repositories) and grows with the
  // App's install count rather than with anything about this repo. The loop stays
  // as the fallback: this endpoint 404s when the App is not installed on the
  // repo, and the loop's per-installation errors are what produce the useful
  // diagnosis in that case.
  try {
    const { data: direct } = await app.request("GET /repos/{owner}/{repo}/installation", {
      owner: repoOwner,
      repo: repoName,
    });
    if (Number.isInteger(direct?.id)) return direct.id;
  } catch {
    // Not installed on this repo, or the endpoint is unavailable — fall through
    // to the probe, which can still find an installation whose repository
    // selection includes it and which produces the better error message.
  }

  const { data: installations } = await app.request("GET /app/installations");

  // Probing each installation is best-effort — one that legitimately can't mint a
  // token (suspended, revoked) must not abort the search. But swallowing the error
  // entirely made a systemic failure (a malformed App private key, a clock skew
  // rejecting every JWT) surface as the misleading "no installation found", which
  // sends the reader to reinstall an App that is in fact installed correctly. Keep
  // the last error and surface it alongside the diagnosis.
  let lastError: unknown;
  for (const installation of installations) {
    try {
      const tempToken = await createInstallationToken(app, installation.id);
      const hasAccess = await checkRepositoryAccess(tempToken, repoOwner, repoName);

      if (hasAccess) {
        return installation.id;
      }
    } catch (error) {
      lastError = error;
    }
  }

  const detail =
    lastError === undefined
      ? ""
      : ` Last error while probing ${installations.length} installation(s): ${errorMessage(lastError)}`;
  throw new Error(
    `No installation found with access to ${repoOwner}/${repoName}. ` +
      `Ensure the GitHub App is installed on the target repository.${detail}`,
  );
};

// for local development only
async function acquireTokenViaGitHubApp(opts?: AcquireTokenOptions): Promise<string> {
  if (!runnerEnv.GITHUB_APP_ID || !runnerEnv.GITHUB_PRIVATE_KEY) {
    throw new Error(
      "cannot acquire token via GitHub App: GITHUB_APP_ID and GITHUB_PRIVATE_KEY must be set",
    );
  }

  const repoContext = parseRepoContext();

  // createAppAuth signs the App JWT for the /app/* and /repos/{owner}/{repo}/installation
  // routes and mints installation tokens through `app.auth()`.
  const app = new Octokit({
    ...appRequestDefaults,
    authStrategy: createAppAuth,
    auth: {
      appId: runnerEnv.GITHUB_APP_ID,
      privateKey: runnerEnv.GITHUB_PRIVATE_KEY.replace(/\\n/g, "\n"),
    },
  });
  const installationId = await findInstallationId(app, repoContext.owner, repoContext.name);
  return await createInstallationToken(app, installationId, opts?.permissions);
}

/**
 * ensure a GitHub token is available in the environment.
 *
 * when OIDC is available (CI), always mints a fresh token scoped to
 * GITHUB_REPOSITORY — overriding any inherited GITHUB_TOKEN that may
 * be scoped to the wrong repo.
 *
 * otherwise falls back to GitHub App credentials for local development.
 *
 * only called from dev-run.ts (test/dev path) — the live action calls
 * main() directly and never calls this.
 */
export async function ensureGitHubToken(): Promise<void> {
  // when OIDC is available, always mint a fresh token scoped to
  // GITHUB_REPOSITORY. the inherited GITHUB_TOKEN may be scoped to a
  // different repo (e.g., this repo's own runner token when tests target
  // arkwarden-io/test-repo).
  if (isOIDCAvailable()) {
    const token = await acquireNewToken();
    setEnvVar("GITHUB_TOKEN", token);
    return;
  }

  if (!runnerEnv.GITHUB_TOKEN && !runnerEnv.GH_TOKEN) {
    const token = await acquireNewToken();
    setEnvVar("GITHUB_TOKEN", token);
  }
}

export async function acquireNewToken(opts?: AcquireTokenOptions): Promise<string> {
  // stashed OIDC creds (opts.oidc) take the OIDC path even after the
  // ACTIONS_ID_TOKEN_REQUEST_* env vars are scrubbed — that's what lets a
  // mid-run re-mint work after the scrub. otherwise fall back to the env check.
  if (opts?.oidc || isOIDCAvailable()) {
    return await retry(() => acquireTokenViaOIDC(opts), {
      label: "token exchange",
      // stashed creds mean a re-mint mid-run, where a tool call is waiting on the token
      delaysMs: opts?.oidc ? [1_000, 2_000] : STARTUP_RETRY_DELAYS_MS,
      shouldRetry: (error) => {
        // 4xx is terminal user state (app not installed, permissions wrong) —
        // retrying just triples our log noise and the user's CI bill (see
        // #693). 5xx/429 are transient (vercel cold start, github outage,
        // rate limit) and should ride the existing backoff.
        if (error instanceof TokenExchangeError) return error.status >= 500 || error.status === 429;
        return (
          error instanceof Error &&
          (error.message.includes("timed out") ||
            error.message.includes("fetch failed") ||
            error.message.includes("ECONNRESET") ||
            error.message.includes("ETIMEDOUT"))
        );
      },
    });
  }
  // running inside GitHub Actions but the OIDC env vars are absent — the
  // workflow is missing `permissions: id-token: write`. surface an
  // actionable, customer-facing message; the GitHub-App branch below is
  // local-dev only. see #739.
  if (runnerEnv.GITHUB_ACTIONS === "true") {
    throw new Error(
      `missing \`permissions: id-token: write\` on the ${PRODUCT_NAME} workflow job.\n` +
        "\n" +
        `${PRODUCT_NAME} mints short-lived GitHub App installation tokens via OIDC and\n` +
        "requires `id-token: write` to be granted at the job level. add the\n" +
        "following to your workflow yaml:\n" +
        "\n" +
        "  jobs:\n" +
        `    ${PRODUCT_SLUG}:\n` +
        "      permissions:\n" +
        `        id-token: write   # mint ${PRODUCT_NAME} installation tokens via OIDC\n` +
        "        contents: read    # for actions/checkout\n" +
        "\n" +
        `see ${DOC_LINKS.workflowPermissions} for the full template.`,
    );
  }
  // local development via GitHub App
  return await acquireTokenViaGitHubApp(opts);
}

export interface RepoContext {
  owner: string;
  name: string;
}

/**
 * Parse repository context from GITHUB_REPOSITORY environment variable.
 */
export function parseRepoContext(): RepoContext {
  const githubRepo = runnerEnv.GITHUB_REPOSITORY;
  if (!githubRepo) {
    throw new Error("GITHUB_REPOSITORY environment variable is required");
  }

  const [owner, name] = githubRepo.split("/");
  if (!owner || !name) {
    throw new Error(`Invalid GITHUB_REPOSITORY format: ${githubRepo}. Expected 'owner/repo'`);
  }

  return { owner, name };
}

export type OctokitWithPlugins = InstanceType<
  ReturnType<typeof Octokit.plugin<typeof Octokit, [typeof throttling]>>
>;

export interface ResourceUsage {
  requestCount: number;
  rateLimitRemaining: number | null;
  rateLimitResetMs: number | null;
}

function emptyResourceUsage(): ResourceUsage {
  return {
    requestCount: 0,
    rateLimitRemaining: null,
    rateLimitResetMs: null,
  };
}

// `core` and `graphql` are always seeded below, so they're declared as required
// (the index signature still admits other resources, which are added on demand).
const usageByResource: Record<string, ResourceUsage> & {
  core: ResourceUsage;
  graphql: ResourceUsage;
} = {
  core: emptyResourceUsage(),
  graphql: emptyResourceUsage(),
};

export interface UsageSummary {
  version: 1;
  github: {
    core: ResourceUsage;
    graphql: ResourceUsage;
  };
}

function getGitHubUsageSummary(): UsageSummary {
  return {
    version: 1,
    github: {
      core: usageByResource.core,
      graphql: usageByResource.graphql,
    },
  };
}

export async function writeGitHubUsageSummaryToFile(path: string): Promise<void> {
  const summary = getGitHubUsageSummary();
  // the directory is shell-writable and the name predictable: create the staging file exclusively
  // without following a link (a taken name gets a random suffix), then rename it into place
  const tmpPath = writeToolOutputFile(
    dirname(path),
    `.usage-summary-${process.pid}.tmp`,
    JSON.stringify(summary),
  );
  await rename(tmpPath, path);
}

export function createOctokit(
  token: string,
  refreshAuth?: (stale: string) => Promise<string>,
): OctokitWithPlugins {
  // `OctokitWithPlugins` initialization based on https://github.com/actions/toolkit/blob/2506e78e82fbd2f9e94d63e75f5309118c8de1b1/packages/github/src/github.ts#L15-L22
  // we can't use it directly because it's stuck on `@octokit/core@v5` and we use the hottest `@octokit/core@v7`
  //
  // Auth is applied in the request hook below rather than via the constructor
  // `auth` option: a 401 can swap in a re-minted installation token mid-run
  // (GitHub can reject a freshly-minted token while it replicates; pullfrog #891
  // re-acquires one), and the hook owning the Authorization header end-to-end
  // means no auth strategy clobbers the refreshed token on the replayed request.
  let currentToken = token;
  const OctokitWithPlugins = Octokit.plugin(throttling);
  const octokit = new OctokitWithPlugins({
    // a stalled connection to GitHub would otherwise hang a tool call until the
    // run's activity watchdog; GitHub Enterprise Server is honoured as in token.ts
    request: { fetch: timeoutFetch },
    ...(runnerEnv.GITHUB_API_URL ? { baseUrl: runnerEnv.GITHUB_API_URL } : {}),
    throttle: {
      // retry twice, and only for a wait short enough to sit through: a primary
      // limit reset can be most of an hour away
      onRateLimit: (retryAfter, _options, _octokit, retryCount) => {
        return retryCount <= 2 && retryAfter <= MAX_RATE_LIMIT_WAIT_SECONDS;
      },
      onSecondaryRateLimit: (retryAfter, _options, _octokit, retryCount) => {
        return retryCount <= 2 && retryAfter <= MAX_RATE_LIMIT_WAIT_SECONDS;
      },
    },
  });

  const onResponse = (response: OctokitResponseShim) => {
    const resource = response.headers["x-ratelimit-resource"];
    if (!resource) {
      return response;
    }
    usageByResource[resource] ??= emptyResourceUsage();
    const usage = usageByResource[resource];
    usage.requestCount++;
    const remaining = response.headers["x-ratelimit-remaining"];
    const reset = response.headers["x-ratelimit-reset"];
    if (remaining !== undefined) {
      usage.rateLimitRemaining = Number(remaining);
    }
    if (reset !== undefined) {
      usage.rateLimitResetMs = Number(reset) * 1000;
    }
    return response;
  };

  octokit.hook.wrap("request", async (request, options) => {
    // snapshot the token we're about to use; refreshAuth single-flights on it so
    // concurrent requests that all sent the same stale token coalesce to one mint.
    const sentToken = currentToken;
    options.headers.authorization = `token ${sentToken}`;
    try {
      const response = await request(options);
      onResponse(response);
      return response;
    } catch (error) {
      if (
        isObject(error) &&
        "response" in error &&
        isObject(error.response) &&
        "headers" in error.response &&
        isObject(error.response.headers)
      ) {
        onResponse(error.response as OctokitResponseShim);
      }
      // GitHub rejected the installation token with 401 — re-acquire a fresh one
      // and replay the request once. covers the post-mint replication window
      // where a just-minted token is briefly unrecognised. see pullfrog #891.
      if (refreshAuth && isObject(error) && "status" in error && error.status === 401) {
        currentToken = await refreshAuth(sentToken);
        options.headers.authorization = `token ${currentToken}`;
        const response = await request(options);
        onResponse(response);
        return response;
      }
      throw error;
    }
  });

  return octokit;
}
