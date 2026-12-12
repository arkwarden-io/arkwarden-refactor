import { resolveEnv } from "@arkwarden/core/secrets";
import { isCredentialPointerName } from "#app/mcp/workspaceCredentials";
import { isFederationEnvName } from "#app/utils/agent/federationEnv";

/**
 * The environment of the sandboxed shell and of the lifecycle hooks that run in it.
 *
 * The shell's network allow-list limits WHERE it can connect, not what it can
 * do there: with an authenticated client, an allowed host still takes an upload
 * (a `git push`, a GitHub API write, an `npm publish`, a `twine upload`). So the
 * environment must carry no token that authenticates one. `resolveEnv` already
 * drops secret-bearing names (`*_TOKEN`, `*_PASSWORD`, ...) from both modes, and
 * the restricted mode is an allow-list that never admits them; this is the
 * explicit, tested second layer for the GitHub and package-registry credentials,
 * and it holds even for a name the workflow put on the env allow-list, because
 * such a token and an allowed registry host together are an exfiltration path.
 *
 * Names are matched whole and case-insensitively. Not covered: a credential the
 * agent finds on disk (the runner's `~/.npmrc`, `~/.pypirc`, a git credential
 * helper), which the sandbox's mounts and the file-tool denies are for. The variables that
 * point at such a file (`GOOGLE_APPLICATION_CREDENTIALS`, `AWS_SHARED_CREDENTIALS_FILE`, ...)
 * are dropped here too, and the files themselves are hidden (`workspaceCredentials.ts`).
 * The Anthropic federation variables go the same way: the token file's path, and the rule and
 * organisation ids that name what the file's token can be exchanged for.
 */
const PUBLISH_CREDENTIAL_NAME = new RegExp(
  `^(?:${[
    // GitHub
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "GITHUB_PAT",
    // the other CI hosts' job tokens: Azure Pipelines `System.AccessToken`, GitLab's job token,
    // and the project access token a GitLab write run pushes with
    "SYSTEM_ACCESSTOKEN",
    "CI_JOB_TOKEN",
    "ARKWARDEN_GITLAB_TOKEN",
    // npm, yarn, pnpm
    "NPM_TOKEN",
    "NODE_AUTH_TOKEN",
    "YARN_NPM_AUTH_TOKEN",
    "YARN_NPM_AUTH_IDENT",
    "NPM_CONFIG_.*AUTH.*",
    // PyPI and Python publishers
    "TWINE_.*",
    "PYPI_.*",
    "UV_PUBLISH_.*",
    "HATCH_INDEX_.*",
    "POETRY_PYPI_TOKEN_.*",
    "POETRY_HTTP_BASIC_.*",
    // other registries the agent might be given
    "CARGO_REGISTRY_TOKEN",
    "CARGO_REGISTRIES_.*_TOKEN",
    "GEM_HOST_API_KEY",
    "RUBYGEMS_API_KEY",
  ].join("|")})$`,
  "i",
);

/** Is `name` a CI-host or package-registry credential the shell must never see? */
export function isPublishCredentialName(name: string): boolean {
  return PUBLISH_CREDENTIAL_NAME.test(name);
}

/**
 * Variables that hold a credential document itself, under a name the shared secret patterns
 * do not recognise (`*_JSON`): the Vertex service-account key. `inherit` would hand it to
 * the shell, which has no use for it (the model runs outside it).
 */
const CREDENTIAL_BLOB_NAMES = new Set(["VERTEX_SERVICE_ACCOUNT_JSON"]);

/** The env for the sandboxed shell: `resolveEnv` minus every GitHub and registry credential. */
export function shellEnv(mode: "inherit" | "restricted"): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(resolveEnv(mode)).filter(
      ([name]) =>
        !isPublishCredentialName(name) &&
        !CREDENTIAL_BLOB_NAMES.has(name.toUpperCase()) &&
        !isCredentialPointerName(name) &&
        !isFederationEnvName(name),
    ),
  );
}
