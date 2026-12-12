/**
 * Parse + apply the action's `unsafe_overrides` input — a JSON object of env
 * var overrides that mutate `process.env` at the start of a run. Designed for
 * e2e testing / debugging from `workflow_dispatch`; only callers with
 * `actions:write` on the repo can supply it.
 *
 * The `unsafe` prefix is load-bearing: GH Actions echoes the value verbatim
 * in the runner's step-header log, so the raw JSON (including any values
 * passed in) is visible to anyone with `actions:read` on the calling repo.
 * Treat the run log as compromised for any value placed in `unsafe_overrides`.
 */

import * as core from "@actions/core";
import { errorMessage } from "@arkwarden/core/errors";

/**
 * Names refused even when present in the input. Overriding these would let a
 * caller escape arkwarden's scope (GITHUB_TOKEN), break runner internals
 * (ACTIONS_RUNTIME_*), forge OIDC tokens (ACTIONS_ID_TOKEN_REQUEST_*), or
 * substitute our server-side auth (ARKWARDEN_API_SECRET). The same goes for
 * the names that redirect credentials or code: the host allow-lists that stop
 * a bearer going to an arbitrary host (API_ALLOWED_HOSTS, the model-proxy one),
 * the OIDC audience, the npm registry the agent CLI comes from, the GitHub App
 * credentials, and the variables that make a process load code (PATH, NODE_*,
 * LD_*, BASH_ENV, and the shell and interpreter start-up families below) or write to the runner's file commands. Customer-facing
 * provider keys (ANTHROPIC_API_KEY, OPENAI_API_KEY, CLAUDE_CODE_OAUTH_TOKEN,
 * etc.) are intentionally NOT denied — overriding those is the use case.
 */
export const DENIED_OVERRIDE_NAMES: ReadonlySet<string> = new Set([
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "ACTIONS_RUNTIME_TOKEN",
  "ACTIONS_RUNTIME_URL",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "ACTIONS_CACHE_URL",
  "ARKWARDEN_API_SECRET",
  "VERCEL_AUTOMATION_BYPASS_SECRET",
  "API_ALLOWED_HOSTS",
  "ARKWARDEN_MODEL_PROXY_ALLOWED_HOSTS",
  "GITHUB_OIDC_AUDIENCE",
  "NPM_REGISTRY",
  "GITHUB_REPOSITORY",
  "GITHUB_APP_ID",
  "GITHUB_PRIVATE_KEY",
  "ARKWARDEN_DISABLE_SECURITY_INSTRUCTIONS",
  "PATH",
  "NODE_OPTIONS",
  "NODE_PATH",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "BASH_ENV",
  "GITHUB_ENV",
  "GITHUB_PATH",
  "GITHUB_STATE",
  "GITHUB_OUTPUT",
  // `CI=false` skips the managed settings (the agent's deny lists and web-fetch gate)
  // and the fenced scanner config of an untrusted tree
  "CI",
  // the Azure Pipelines agent's only CI signal: clearing it there is `CI=false`, and setting
  // it elsewhere would make the run report to the wrong host
  "TF_BUILD",
  "TF_PLUGIN_CACHE_DIR",
]);

/**
 * Whole families refused by prefix, matched case-insensitively: an exact-name
 * list cannot enumerate every variable a process reads to find its API host,
 * its credentials, its proxy, its trust store or code to load.
 *   - `GITHUB_` / `ACTIONS_`: the runner's own identity, API and server URLs
 *     (GITHUB_API_URL, GITHUB_SERVER_URL, GITHUB_GRAPHQL_URL, ...) and file commands
 *   - `GIT_`: git's config, askpass, ssh and exec-path switches
 *   - `NODE_` / `NPM_CONFIG_`: NODE_OPTIONS, NODE_EXTRA_CA_CERTS,
 *     NODE_TLS_REJECT_UNAUTHORIZED, the npm registry and auth settings
 *   - `LD_` / `DYLD_`: the dynamic loader
 *   - `INPUT_`: how `core.getInput` reads the action's own inputs (`INPUT_SHELL`,
 *     `INPUT_PUSH`, `INPUT_TOKEN`, `INPUT_API_TOKEN`): overrides are applied before any
 *     input is read, so one here would rewrite what the workflow set
 *   - `RUNNER_`: the runner's temp, tool-cache and workspace locations
 *   - `SYSTEM_` / `AGENT_` / `BUILD_`: the Azure Pipelines agent's job token, collection URL,
 *     pull request ids, repository identity and temp and source locations
 *   - `GITLAB_` / `CI_`: the GitLab runner's CI signal (`GITLAB_CI`, which clearing would be
 *     `CI=false` there), its job token, server and API URLs, project and merge request ids, and
 *     the target branch the gate reads waivers and the baseline from
 *   - `TFLINT_` / `TF_CLI_`: tflint's config and plugin directory, and the arguments
 *     and config file terraform takes from the environment
 *   - `BASH_FUNC_`: exported shell functions, which bash imports at start-up and which
 *     would shadow `jq`, `curl` and `cat` in the agent's managed hook script
 *   - `PYTHON` / `PERL` / `RUBY` / `JAVA_` / `_JAVA_` / `JDK_JAVA_`: interpreter and JVM
 *     start-up options (PYTHONHOME, PERL5OPT, RUBYOPT, JAVA_TOOL_OPTIONS, ...)
 */
const DENIED_OVERRIDE_PREFIXES: readonly string[] = [
  "GITHUB_",
  "ACTIONS_",
  "GIT_",
  "NODE_",
  "NPM_CONFIG_",
  "LD_",
  "DYLD_",
  "INPUT_",
  "RUNNER_",
  "SYSTEM_",
  "AGENT_",
  "BUILD_",
  "GITLAB_",
  "CI_",
  "TFLINT_",
  "TF_CLI_",
  "BASH_FUNC_",
  "PYTHON",
  "PERL",
  "RUBY",
  "JAVA_",
  "_JAVA_",
  "JDK_JAVA_",
];

/** Proxy, trust-store and shell/interpreter start-up names, denied whatever their case. */
const DENIED_OVERRIDE_NAMES_ANY_CASE: ReadonlySet<string> = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "ENV",
  "BASH_ENV",
  "HOME",
  "SHELL",
  "SHELLOPTS",
  "BASHOPTS",
  "PS4",
  "PROMPT_COMMAND",
  "GOFLAGS",
  "TF_CLI_CONFIG_FILE",
]);

/** Whether `name` may not be overridden: an exact deny-list name, a denied family, or a
 *  proxy / trust-store / start-up name in any case. */
export function isDeniedOverride(name: string): boolean {
  if (DENIED_OVERRIDE_NAMES.has(name)) return true;
  const upper = name.toUpperCase();
  return (
    DENIED_OVERRIDE_NAMES_ANY_CASE.has(upper) ||
    DENIED_OVERRIDE_NAMES.has(upper) ||
    DENIED_OVERRIDE_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}

export interface ApplyOverridesResult {
  applied: string[];
  denied: string[];
}

/** Parse the JSON input. Returns `{}` for empty/whitespace. Throws on shape errors. */
export function parseOverrides(raw: string): Record<string, string> {
  const trimmed = raw.trim();
  if (!trimmed) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`invalid UNSAFE_OVERRIDES: not valid JSON (${errorMessage(err)})`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`invalid UNSAFE_OVERRIDES: must be a JSON object`);
  }

  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "string") {
      throw new Error(
        `invalid UNSAFE_OVERRIDES: key "${key}" must have a string value (got ${typeof value})`,
      );
    }
    out[key] = value;
  }
  return out;
}

/**
 * Mutate `params.env` in place with the supplied JSON overrides, skipping any
 * name `isDeniedOverride` refuses. Each applied value is registered with
 * `core.setSecret` so the runner masks it in subsequent log output, and the
 * raw `UNSAFE_OVERRIDES` env var is deleted so spawned subprocesses don't
 * inherit the original JSON (which would defeat both the deny-list and the
 * masking by exposing the values verbatim).
 *
 * Returns the applied/denied breakdown so the caller can render an audit log.
 */
export function applyOverrides(params: {
  raw: string;
  env: NodeJS.ProcessEnv;
}): ApplyOverridesResult {
  const overrides = parseOverrides(params.raw);
  const applied: string[] = [];
  const denied: string[] = [];
  for (const [key, value] of Object.entries(overrides)) {
    if (isDeniedOverride(key)) {
      denied.push(key);
      continue;
    }
    if (value.length > 0) core.setSecret(value);
    params.env[key] = value;
    applied.push(key);
  }
  delete params.env.UNSAFE_OVERRIDES;
  return { applied, denied };
}
