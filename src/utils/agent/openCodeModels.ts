// OpenCode-as-source-of-truth for BYOK detection.
//
// `opencode models` returns the `provider/model` specifiers that OpenCode
// can actually route given the current env (workflow env block + GH Actions
// secrets) and `auth.json` (Codex / future managed credentials). This is
// authoritative — strictly more accurate than the static
// `provider.envVars + provider.managedCredentials` catalog in `models.ts`
// for the "do we have BYOK auth?" gate. The catalog can (and will) miss
// new auth shapes; OpenCode itself can't.
//
// It is NOT authoritative for answering *no*, though: the subprocess
// intermittently exits 0 having printed only an alphabetical prefix of its
// catalog, so an absent entry proves nothing on its own. `validateAgentApiKey`
// cross-checks the model's own env vars before calling a key missing — see
// upstream #1109.
//
// Two captures per run:
//   1. `captureBaselineModels` — called BEFORE Codex `auth.json` is
//      materialized. The set OpenCode can serve from the runner's pre-existing
//      environment alone (workflow `env:` block + GH Actions secrets).
//   2. `captureAuthorizedModels` — called AFTER Codex `auth.json`
//      materialization. The authoritative set for BYOK decisions (fallback +
//      validateAgentApiKey).
//
// The set difference (`authorized - baseline`) is the contribution of the
// Codex OAuth credential to this run — logged once for operator visibility.
//
// Memoized at module scope so the two consumers
// (`selectFallbackModelIfNeeded` + `autoSelectModel`) share one shell-out.

import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { getModelEnvVars } from "@arkwarden/models/catalog";
import { log } from "#app/utils/cli";
import { envWithout, runnerEnv } from "#app/utils/processEnv";

/**
 * Anthropic credentials that ONLY claude-code can present. opencode's anthropic
 * provider authenticates from `ANTHROPIC_API_KEY` and nothing else, so holding
 * one of these is not evidence opencode can serve a Claude model.
 *
 * `ANTHROPIC_AUTH_TOKEN` (the gateway variable) is kept out of the catalog's
 * `anthropic.envVars` entirely. `CLAUDE_CODE_OAUTH_TOKEN` is in it, because the
 * Cloud's paste affordances read `getModelEnvVars` — so it is subtracted here instead, via `getOpenCodeEnvVars`
 * at every opencode-facing gate. Left in, it let `autoSelectModel` pin a Claude
 * model on a subscription-only account and hand it to opencode, which died with
 * `Model not found` before the first turn.
 */
export const CLAUDE_CODE_ONLY_CREDENTIALS = ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

/**
 * `getModelEnvVars` minus the credentials only claude-code can present — the
 * right question for every opencode-facing gate (auto-select, key validation).
 * `getModelEnvVars` answers "which credentials can serve this model"; this
 * answers "which can serve it UNDER OPENCODE", the only one those gates may
 * act on.
 */
export function getOpenCodeEnvVars(model: string): string[] {
  return getModelEnvVars(model).filter((v) => !CLAUDE_CODE_ONLY_CREDENTIALS.includes(v));
}

/** What `opencode models` is not given: the engine's own tokens and the runner's control names. */
const WITHHELD_FROM_MODEL_LISTING = [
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
  "CI",
  "TF_BUILD",
  "TF_PLUGIN_CACHE_DIR",
];

let baseline: Set<string> | undefined;
let authorized: Set<string> | undefined;
let failure: string | undefined;

function readModels(cliPath: string): Set<string> {
  // spawnSync, not execFileSync: we want opencode's stderr as a VALUE rather
  // than a throw, so `getModelsFailure` can hand the real reason to
  // `validateAgentApiKey` instead of letting an empty set read as "you have no
  // key". `stdio` also keeps that stderr out of the job log, which
  // execFileSync leaked to the parent once per capture.
  //
  // SECURITY: this runs on the host, before any trust gate, so it must not execute anything
  // the checked-out tree supplies. It runs from an empty engine-owned directory (opencode
  // finds `.opencode/**` plugins and `opencode.json` from its cwd, and the checkout is not
  // on that path), with project config switched off, and without the secrets the engine
  // itself holds (GitHub and OIDC tokens): provider keys stay, they are what it lists by.
  const scratch = mkdtempSync(join(runnerEnv.RUNNER_TEMP || tmpdir(), "arkwarden-models-"));
  let result: SpawnSyncReturns<string>;
  try {
    result = spawnSync(cliPath, ["models"], {
      encoding: "utf-8",
      timeout: 30_000,
      cwd: scratch,
      env: { ...envWithout(WITHHELD_FROM_MODEL_LISTING), OPENCODE_DISABLE_PROJECT_CONFIG: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (result.status !== 0) {
    // a timeout or spawn failure kills the child before it writes stderr, so
    // `result.error` carries the only reason there is. without folding it in,
    // `failure` stays undefined and the empty set reaches `validateAgentApiKey`
    // as a bare "you have no key" verdict for what is really a runner problem.
    // the CLI paints its errors; this gets re-rendered into a PR comment, where
    // raw escapes read as literal `[91m` noise.
    const stderr = stripVTControlCharacters(result.stderr ?? "").trim();
    failure = stderr || result.error?.message;
    log.debug(`» \`opencode models\` failed (${result.status}): ${failure}`);
    return new Set();
  }
  failure = undefined;
  return new Set(
    (result.stdout ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  );
}

/**
 * Why the last `opencode models` came back empty, in opencode's own words.
 *
 * An unloadable repo config (`opencode.json`, `.opencode/**`) is the common
 * cause and is fatal — opencode's schema is strict, so every later invocation
 * fails the same way. Without this the empty set reaches `validateAgentApiKey`
 * and the run dies telling the user to go add provider secrets, which is a
 * false lead.
 */
export function getModelsFailure(): string | undefined {
  return failure;
}

/** Snapshot the set of models OpenCode can serve from the current env, BEFORE
 * ArkWarden-stored credentials are merged in. Call once early in `main.ts`. */
export function captureBaselineModels(cliPath: string): void {
  baseline = readModels(cliPath);
  log.debug(`» opencode baseline: ${baseline.size} models`);
}

/** Snapshot the set of models OpenCode can serve AFTER dbSecrets +
 * Codex auth.json are in place. Logs the diff against the baseline as
 * `» BYOK auth enabled N model(s): …`. */
export function captureAuthorizedModels(cliPath: string): void {
  authorized = readModels(cliPath);
  const base = baseline;
  if (base) {
    const diff = [...authorized].filter((m) => !base.has(m));
    if (diff.length > 0) {
      log.info(`» BYOK auth enabled ${diff.length} model(s): ${diff.join(", ")}`);
    }
  }
  log.debug(`» opencode authorized: ${authorized.size} models`);
}

/** Authorized set captured after ArkWarden-stored auth is applied. Throws if
 * called before `captureAuthorizedModels` — the call sites (fallback gate,
 * api-key validation, auto-select) all run strictly after capture. */
export function getAuthorizedModels(): Set<string> {
  if (!authorized) {
    throw new Error("getAuthorizedModels called before captureAuthorizedModels");
  }
  return authorized;
}
