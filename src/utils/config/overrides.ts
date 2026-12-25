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
 * The only names `unsafe_overrides` may set: provider credentials, the settings that pick a model,
 * the Cloud backend (`API_URL`, still held to `API_ALLOWED_HOSTS`), log levels, and Terraform
 * input variables (the `TF_VAR_` family). Everything else is refused. A process reads too many
 * variables to find its API host, credentials, proxy, trust store or code to load for a list of
 * refused names to stay complete. `OPENAI_COMPATIBLE_BASE_URL` is left out on purpose: it sends
 * the workflow's key to whatever host it names. A new provider in the model catalog needs its
 * variables added here (`overrides.test.ts` fails until they are).
 */
export const ALLOWED_OVERRIDE_NAMES: ReadonlySet<string> = new Set([
  "AI_GATEWAY_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CODEX_AUTH_JSON",
  "DEEPSEEK_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "MOONSHOT_API_KEY",
  "OPENAI_API_KEY",
  "OPENCODE_API_KEY",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_REGION",
  "BEDROCK_MODEL_ID",
  "GOOGLE_CLOUD_PROJECT",
  "VERTEX_LOCATION",
  "VERTEX_MODEL_ID",
  "VERTEX_SERVICE_ACCOUNT_JSON",
  "OPENAI_COMPATIBLE_API_KEY",
  "OPENAI_COMPATIBLE_MODEL_ID",
  "ARKWARDEN_AGENT",
  "ARKWARDEN_MODEL",
  "API_URL",
  "LOG_LEVEL",
  "TF_LOG",
]);

/** Whether `unsafe_overrides` may set `name`. The match is exact, case included. */
export function isAllowedOverride(name: string): boolean {
  return ALLOWED_OVERRIDE_NAMES.has(name) || /^TF_VAR_\w+$/.test(name);
}

export interface ApplyOverridesResult {
  applied: string[];
  /** Names not on the allow-list, left as they were. */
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
 * name `isAllowedOverride` refuses. Each applied value is registered with
 * `core.setSecret` so the runner masks it in subsequent log output, and the
 * raw `UNSAFE_OVERRIDES` env var is deleted so spawned subprocesses don't
 * inherit the original JSON (which would defeat both the allow-list and the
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
    if (!isAllowedOverride(key)) {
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
