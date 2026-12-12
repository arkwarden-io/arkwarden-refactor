/**
 * Which host variables `pnpm docker` hands to the `--privileged` local container.
 *
 * An allow-list, not a deny-list: the container runs the action's code, the agent
 * and the tools it spawns with the forwarded environment, so a host variable
 * reaches it only if the action (or a tool it runs) is known to read it. Anything
 * else in the developer's shell (cloud keys for other projects, tokens, a stray
 * `.env` entry) stays on the host.
 *
 * The exact names are derived from `processEnv.ts` (`runnerEnv`, `actionEnv`,
 * `cloudEnv`), the one place that lists what the engine reads, so a new variable
 * added there is forwarded without touching this file. Names that module cannot
 * list (a provider key resolved by catalog, a `STATE_<name>` entry, a tool's own
 * setting) are named here, as exact names or as prefixes with the reason.
 *
 * Nothing in this file reads `process.env`: `selectContainerEnv` takes the
 * environment as an argument, and `loadActionDotenv` takes its target.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "dotenv";
import { actionEnv, cloudEnv, runnerEnv } from "#app/utils/processEnv";

/**
 * Host variables the container sets for itself. `HOME`, `TMPDIR` and `CI` come from the
 * Dockerfile, `PATH` from the image, and the entrypoint runs the command as `testuser`
 * with `HOME=/tmp/home`; a host `PATH`/`HOME`/`PWD` would point at paths that do not
 * exist inside it and break the toolchain.
 */
const CONTAINER_OWNED = new Set(["HOME", "PATH", "PWD"]);

/**
 * Outer-CI workflow-run identifiers. When the suite runs inside this repo's own CI they
 * name THAT run, not the test repo the harness acts on (e.g. arkwarden-io/test-repo).
 * Code that uses them as keys on the test repo (`resolveRun()`'s
 * `actions.listJobsForWorkflowRun`) would 404, so the action must see them as unset.
 * `GITHUB_REPOSITORY` and `GITHUB_TOKEN` are genuinely needed and are not listed.
 */
const OUTER_RUN_VARS = new Set([
  "GITHUB_RUN_ID",
  "GITHUB_RUN_NUMBER",
  "GITHUB_RUN_ATTEMPT",
  "GITHUB_JOB",
  "GITHUB_WORKFLOW",
  "GITHUB_WORKFLOW_SHA",
  "GITHUB_ACTION",
  "GITHUB_REF",
  "GITHUB_SHA",
  "GITHUB_HEAD_REF",
  "GITHUB_BASE_REF",
  "GITHUB_TRIGGERING_ACTOR",
]);

/**
 * Variables read without a literal `process.env.X` (so absent from `processEnv.ts`'s
 * groups), or by a tool the action spawns.
 *
 * Deliberately NOT listed:
 *  - `AUTHORIZED`, `YARN_ENABLE_SCRIPTS`, `COREPACK_NPM_REGISTRY`: the action sets these
 *    itself on a child environment (install guard, yarn scripts off, corepack registry);
 *    a host value is never an input.
 *  - `XDG_DATA_HOME`: the action points it at its own codex home at run time.
 *  - `PATHEXT`: only consulted on Windows; the container is Linux.
 *  - `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`: host file paths that do not
 *    exist in the container.
 */
const EXTRA_NAMES = [
  // model-provider credentials the catalog resolves by name (BYOK)
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
  "MOONSHOT_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENCODE_API_KEY",
  "CODEX_AUTH_JSON",
  "BEDROCK_MODEL_ID",
  "CLOUD_ML_REGION",
  // cloud credentials terraform plan consumes without a shared prefix (plan.ts)
  "GOOGLE_CREDENTIALS",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_KEYFILE_JSON",
  "GOOGLE_OAUTH_ACCESS_TOKEN",
  "GOOGLE_PROJECT",
  "GOOGLE_REGION",
  "GOOGLE_ZONE",
  "GOOGLE_IMPERSONATE_SERVICE_ACCOUNT",
  // pull-request context read from the event payload (baseRefConfig.ts, pullRequestEvent.ts)
  "GITHUB_EVENT_PATH",
  // proxies the install and fetch paths honour
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
] as const;

/**
 * Families forwarded by prefix, each because the action or a tool reads an open-ended
 * set of names under it.
 */
export const DOCKER_ENV_ALLOW_PREFIXES: readonly string[] = [
  // `core.getInput("x")` reads `INPUT_X`
  "INPUT_",
  // `core.getState("x")` reads `STATE_X`
  "STATE_",
  // the runner's context (`RUNNER_TEMP`, `RUNNER_DEBUG`, tool cache) and its token
  // endpoints/debug switches (`ACTIONS_ID_TOKEN_REQUEST_*`, `ACTIONS_STEP_DEBUG`)
  "RUNNER_",
  "ACTIONS_",
  // the action's own knobs (`ARKWARDEN_MCP_TOKEN`, `ARKWARDEN_INIT_CONCURRENCY`, ...)
  "ARKWARDEN_",
  // the agents' own configuration: Claude Code, the Anthropic API/proxy, OpenAI and
  // OpenAI-compatible endpoints, Vertex, and OTLP export
  "ANTHROPIC_",
  "CLAUDE_CODE_",
  "OPENAI_",
  "VERTEX_",
  "OTEL_",
  // cloud credentials `terraform plan` consumes (plan.ts `CLOUD_CRED_PREFIXES`)
  "AWS_",
  "ARM_",
  "AZURE_",
  "GCLOUD_",
  "GOOGLE_CLOUD_",
  "TF_VAR_",
  "TF_TOKEN_",
  "TF_CLI_",
];

/** Exact names forwarded: `processEnv.ts`'s groups plus the extras, minus what the container owns. */
export const DOCKER_ENV_ALLOW_NAMES: ReadonlySet<string> = new Set(
  [...Object.keys(runnerEnv), ...Object.keys(actionEnv), ...Object.keys(cloudEnv), ...EXTRA_NAMES]
    .filter((name) => !CONTAINER_OWNED.has(name))
    .filter((name) => !OUTER_RUN_VARS.has(name)),
);

/** Whether the host variable `name` is handed to the container. */
export function isForwardedToContainer(name: string): boolean {
  if (CONTAINER_OWNED.has(name) || OUTER_RUN_VARS.has(name)) return false;
  return (
    DOCKER_ENV_ALLOW_NAMES.has(name) ||
    DOCKER_ENV_ALLOW_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

/** The part of `env` the container receives: allow-listed names with a defined value. */
export function selectContainerEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && isForwardedToContainer(name)) out[name] = value;
  }
  return out;
}

/**
 * The env var that lists, space-separated, the names whose value in the env file is base64.
 * docker-entrypoint.sh decodes them before it runs anything; keep the two in step.
 */
export const BASE64_ENV_LIST = "ARKWARDEN_BASE64_ENV";

/**
 * The container's `--env-file` content for `env`. That format is one `KEY=value` per line, so
 * a multi-line value (a PEM key) is written base64-encoded and named in `BASE64_ENV_LIST`
 * instead of going on the docker command line, where any user on the host can read it in `ps`.
 */
export function containerEnvFile(env: NodeJS.ProcessEnv): string {
  const lines: string[] = [];
  const encoded: string[] = [];
  for (const [key, value] of Object.entries(selectContainerEnv(env))) {
    // the list is the engine's own: a host variable of that name would rewrite it
    if (key === BASE64_ENV_LIST) continue;
    if (value.includes("\n") || value.includes("\r")) {
      lines.push(`${key}=${Buffer.from(value, "utf8").toString("base64")}`);
      encoded.push(key);
    } else {
      lines.push(`${key}=${value}`);
    }
  }
  if (encoded.length > 0) lines.push(`${BASE64_ENV_LIST}=${encoded.join(" ")}`);
  return `${lines.join("\n")}\n`;
}

/**
 * Load the action directory's own local env file into `target`, and nothing else.
 * A file in a PARENT directory sits outside this repository, so it is never read:
 * whatever is in it was not put there for this project and would otherwise flow
 * into the container.
 */
export function loadActionDotenv(actionDir: string, target: NodeJS.ProcessEnv): void {
  config({ path: join(actionDir, ".env"), processEnv: target, quiet: true });
}

/**
 * Write the container's `--env-file` (model keys, tokens) where only this user can reach it:
 * a fresh 0700 directory from `mkdtemp`, so a name another user planted in the shared temp
 * dir is never opened or followed, and the file itself is created exclusively with mode 0600.
 * `remove` deletes the whole directory and is safe to call twice.
 */
export function writePrivateEnvFile(content: string): { file: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-docker-"));
  const file = join(dir, "env.list");
  writeFileSync(file, content, { mode: 0o600, flag: "wx" });
  return { file, remove: () => rmSync(dir, { recursive: true, force: true }) };
}
