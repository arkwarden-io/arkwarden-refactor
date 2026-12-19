/**
 * The one module that touches `process.env`.
 *
 * Every other module reads the environment through these accessors, so the set of
 * variables the engine depends on is a typed list in one place instead of ~170 string
 * literals spread over the tree. `src/utils/processEnv.test.ts` fails on a new
 * `process.env` read anywhere else.
 *
 * LIVE, NOT A SNAPSHOT. Each property is a getter that reads `process.env` at the moment
 * it is accessed. That is deliberate: the run mutates its own environment as it goes
 * (`ANTHROPIC_AUTH_TOKEN` after the proxy token is minted, `XDG_DATA_HOME` once the codex
 * home exists, `ARKWARDEN_TEMP_DIR` after setup), and tests set variables per case. A
 * value captured at import would go stale. Values are returned exactly as the process
 * holds them (`string | undefined`, no trimming, no defaults), so every call site keeps
 * its own parsing and its own fallback.
 *
 * This file must stay free of `@arkwarden/*` and `#app/*` imports: it is reachable
 * from `src/entry.ts`, which runs with no node_modules (see `pnpm check:entrypoints`).
 *
 * Direct reads that remain elsewhere are child-process environment construction (the
 * whole inherited environment is copied or filtered on purpose). Each carries an
 * `env-direct:` marker comment, which the lint test honours.
 */

type EnvGroup<K extends string> = { readonly [N in K]: string | undefined };

function liveGroup<const K extends readonly string[]>(names: K): EnvGroup<K[number]> {
  const group = {} as Record<string, string | undefined>;
  for (const name of names) {
    Object.defineProperty(group, name, {
      enumerable: true,
      get: () => process.env[name],
    });
  }
  return group as EnvGroup<K[number]>;
}

/** The GitHub Actions runner and the host process: `GITHUB_*`, `RUNNER_*`, `ACTIONS_*`, `CI`, `PATH`, `HOME`. */
export const runnerEnv = liveGroup([
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_STEP_DEBUG",
  "CI",
  "DOCKER_HOST",
  "GH_TOKEN",
  "GITHUB_ACTION",
  "GITHUB_ACTION_PATH",
  "GITHUB_ACTION_REF",
  "GITHUB_ACTION_REPOSITORY",
  "GITHUB_ACTIONS",
  "GITHUB_ACTOR",
  "GITHUB_API_URL",
  "GITHUB_APP_ID",
  "GITHUB_BASE_REF",
  "GITHUB_EVENT_NAME",
  "GITHUB_JOB",
  "GITHUB_PRIVATE_KEY",
  "GITHUB_REF",
  "GITHUB_REPOSITORY",
  "GITHUB_RUN_ATTEMPT",
  "GITHUB_RUN_ID",
  "GITHUB_RUN_NUMBER",
  "GITHUB_SERVER_URL",
  "GITHUB_SHA",
  "GITHUB_STATE",
  "GITHUB_STEP_SUMMARY",
  "GITHUB_TOKEN",
  "GITHUB_WORKFLOW",
  "GITHUB_WORKFLOW_REF",
  "GITHUB_WORKFLOW_SHA",
  "GITHUB_WORKSPACE",
  "HOME",
  "PATH",
  "PIPX_BIN_DIR",
  "PIPX_HOME",
  "RUNNER_DEBUG",
  "RUNNER_ENVIRONMENT",
  "RUNNER_NAME",
  "RUNNER_OS",
  "RUNNER_TEMP",
  "RUNNER_TOOL_CACHE",
  "TF_PLUGIN_CACHE_DIR",
] as const);

/** The action's own knobs: inputs the engine reads from the environment, feature switches, output paths. */
export const actionEnv = liveGroup([
  "CLI_VERSION",
  "INFRACOST_API_KEY",
  "INPUT_REQUIRE_SANDBOX",
  "ARKWARDEN_AGENT",
  "ARKWARDEN_DISABLE_CHANGE_IMPACT",
  "ARKWARDEN_DISABLE_SECURITY_INSTRUCTIONS",
  "ARKWARDEN_EXTERNAL_FINDINGS_PATH",
  "ARKWARDEN_FINDINGS_PATH",
  "ARKWARDEN_FORCE_LOCAL_CLI",
  "ARKWARDEN_IAC_INVENTORY_PATH",
  "ARKWARDEN_MCP_PORT",
  "ARKWARDEN_MODEL",
  "ARKWARDEN_OIDC_HANDOFF",
  "ARKWARDEN_PLAN_BUNDLE_PATH",
  "ARKWARDEN_PLAN_BUNDLE_SHA256",
  "ARKWARDEN_PLAN_JSON_PATH",
  "ARKWARDEN_REQUIRE_SANDBOX",
  "ARKWARDEN_SECRET_HOME",
  "ARKWARDEN_TEMP_DIR",
  "ARKWARDEN_TEST_REPO_SETUP",
  "ARKWARDEN_TEST_REPO_TEARDOWN",
  "ARKWARDEN_USAGE_SUMMARY_PATH",
  "LOG_LEVEL",
  "NPM_REGISTRY",
  "UNSAFE_OVERRIDES",
] as const);

/** The Cloud control plane and the managed model proxy: hosts, audience, bypass secret, minted token. */
export const cloudEnv = liveGroup([
  "ANTHROPIC_AUTH_TOKEN",
  "API_ALLOWED_HOSTS",
  "EVIDENCE_STORAGE_HOSTS",
  "API_URL",
  "GEMINI_API_KEY",
  "GITHUB_OIDC_AUDIENCE",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "ARKWARDEN_MODEL_PROXY_ALLOWED_HOSTS",
  "VERCEL_AUTOMATION_BYPASS_SECRET",
] as const);

/** A variable whose name is only known at runtime (a provider key, a `STATE_<name>` entry). Raw, untrimmed. */
export function readRawEnv(name: string): string | undefined {
  return process.env[name];
}

/** Set a variable on this process, for the code that runs after it and the children it spawns. */
export function setEnvVar(name: string, value: string): void {
  process.env[name] = value;
}

/** Remove a variable from this process. */
export function unsetEnvVar(name: string): void {
  delete process.env[name];
}

/**
 * The live environment object, for helpers that take an `env` argument (so a test can
 * pass its own). Defaults like `env = liveEnv()` evaluate per call, never at import.
 */
export function liveEnv(): NodeJS.ProcessEnv {
  return process.env;
}

/**
 * A copy of this process's environment without the named variables, for the environment of a
 * process this one is about to become (`process.execve`) or start.
 */
export function envWithout(names: readonly string[]): NodeJS.ProcessEnv {
  // env-direct: the copy is the new process's whole environment, minus the named variables
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of names) delete env[name];
  return env;
}

/**
 * Whether this process runs in CI, and so must run its commands sandboxed and keep the
 * agent's managed settings. Four independent signals say yes: `CI=true`, the GitHub runner's
 * own `GITHUB_ACTIONS=true`, the Azure Pipelines agent's `TF_BUILD=True` (that agent sets
 * no `CI`) and the GitLab runner's `GITLAB_CI=true`. Any one is enough, so setting `CI=false`
 * (or unsetting it) on a runner does not switch the sandbox off: the safe mode is the default and
 * only a process with no signal runs unsandboxed. `GITHUB_ACTIONS` is a name `unsafe_overrides`
 * refuses (the `GITHUB_` family), so the input cannot take it away either.
 */
export function isCiRun(): boolean {
  return (
    process.env.CI === "true" ||
    process.env.GITHUB_ACTIONS === "true" ||
    process.env.TF_BUILD?.toLowerCase() === "true" ||
    process.env.GITLAB_CI === "true"
  );
}
