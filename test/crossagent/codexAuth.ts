import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AgentResult, TestRunnerOptions, ValidationCheck } from "../utils.ts";
import { defineFixture } from "../utils.ts";

/**
 * codex-auth test — end-to-end Codex ChatGPT-subscription auth smoke.
 *
 * Pins openai/gpt-5.5 (in upstream opencode's Codex `ALLOWED_MODELS` allow
 * list) and runs the full opencode harness against the developer's / CI's
 * `CODEX_AUTH_JSON`. Exercises:
 *
 *   - installCodexAuth() materializes auth.json at $HOME/.local/share/opencode/
 *     with `expires: 0` (forces refresh on first request).
 *   - opencode's CodexAuthPlugin routes openai requests through the ChatGPT
 *     subscription instead of needing OPENAI_API_KEY.
 *
 * requires `CODEX_AUTH_JSON` in the environment. dev-local: put it in
 * `.env`. CI: provisioned as `secrets.CODEX_AUTH_JSON` and forwarded by the
 * `action-agents` job env block in `.github/workflows/test.yml`.
 */

const token = randomUUID();

const fixture = defineFixture(
  {
    prompt: `Call set_output with exactly this token and nothing else: ${token}`,
    shell: "restricted",
    push: "disabled",
    timeout: "4m",
  },
  { localOnly: true },
);

function validator(result: AgentResult): ValidationCheck[] {
  const setOutputCalled = result.structuredOutput !== null;
  const tokenMatches = result.structuredOutput === token;

  // installCodexAuth() emits this log line with the absolute path; we use it
  // to find the per-test HOME (randomized inside runAgentStreaming).
  const pathMatch = result.output.match(/installed Codex auth at (\S+)/);
  const authPath = pathMatch?.[1];

  let authMaterialized = false;

  if (authPath) {
    try {
      readFileSync(authPath, "utf8");
      authMaterialized = true;
    } catch {
      // authMaterialized stays false
    }
  }

  return [
    { name: "set_output", passed: setOutputCalled },
    { name: "token_matches", passed: tokenMatches },
    { name: "auth_materialized", passed: authMaterialized },
  ];
}

export const test: TestRunnerOptions = {
  name: "codex-auth",
  fixture,
  validator,
  agents: ["opencode"],
  env: {
    ARKWARDEN_MODEL: "openai/gpt",
    ARKWARDEN_DISABLE_SECURITY_INSTRUCTIONS: "1",
  },
  coverage: ["src/utils/agent/codexHome.ts", "src/agents/opencode.ts"],
  // forks + contributors without the Codex secret skip cleanly rather than
  // failing on `auth_materialized=✗` and (with fail-fast: true) cascading
  // cancellation across the rest of the matrix. CI on this repo and
  // dev-local with `.env` both have the secret and run the test as normal.
  skipIf: () => (process.env.CODEX_AUTH_JSON ? null : "CODEX_AUTH_JSON unset"),
};
