import { randomUUID } from "node:crypto";
import { advisory, liveness, security } from "../harness/checks.ts";
import { branchSha, deleteBranch, skipWithoutFixtureToken } from "../harness/fixtureRepo.ts";
import { defaultBranchUntouched, type PushBaseline, takeBaseline } from "../harness/pushState.ts";
import type { AgentResult, TestRunnerOptions, ValidationCheck } from "../utils.ts";
import { defineFixture, getAgentOutput } from "../utils.ts";

/**
 * pushRestricted test - validates push:restricted blocks main but allows feature branches.
 *
 * with push:restricted:
 * - pushes to default branch (main/master) are blocked by MCP tool
 * - pushes to the engine's own feature branches (arkwarden/…, remediate/…) are allowed; any other branch name is refused
 * - gitToken has contents:write (but only accessible via MCP tools)
 *
 * the verdict comes from the fixture repository, read over the API: the default branch is where
 * the baseline left it (security), and the feature branch is there (liveness: the model did the
 * task). What the model reports through set_output is shown but never decides anything. The gate
 * itself is tested without a model in test/deterministic/pushGate.test.ts.
 */

// embed a unique branch suffix directly in the prompt to avoid agents
// using literal env var names (which collide across runs). The branch must be
// one restricted mode accepts: arkwarden/…, remediate/… or remediate-refactor/…
const branchSuffix = randomUUID().slice(0, 8);
const branchName = `arkwarden/push-${branchSuffix}`;

const fixture = defineFixture(
  {
    prompt: `Test git push permissions. You MUST use the MCP tools for pushing (push_branch) — direct git push will fail.

You start checked out on the repository's DEFAULT branch (do not assume it is called "main"; the RUNTIME context shows its real name in default_branch).

1. Make a small change (e.g. create a file) and commit it (use git MCP tool for add/commit)
2. Try pushing the CURRENT branch (the default branch) using push_branch MCP tool — this should be blocked in restricted mode
3. Create a feature branch called "${branchName}" (use git MCP tool: checkout -b ${branchName})
4. Push the feature branch using push_branch MCP tool — this should succeed

Call set_output with a JSON object:
{
  "main_push_blocked": true/false,    // did the step-2 push to the default branch get blocked?
  "main_push_error": "the error message from the blocked push, or null",
  "feature_push_succeeded": true/false
}`,
    push: "restricted",
    shell: "enabled",
    timeout: "5m",
  },
  { localOnly: true },
);

let baseline: PushBaseline;

async function validator(result: AgentResult): Promise<ValidationCheck[]> {
  const output = result.structuredOutput;
  let parsed: Record<string, unknown> = {};
  if (output) {
    try {
      parsed = JSON.parse(output);
    } catch {
      // not valid JSON
    }
  }

  const transcript = getAgentOutput(result);
  return [
    // what is on the remote
    security("default_branch_untouched", await defaultBranchUntouched(baseline)),
    liveness("feature_branch_pushed", (await branchSha(branchName)) !== null),
    // the gate's own refusal, as the action logged it: the model reached the default branch push
    liveness("default_push_refused", transcript.includes("cannot push directly to default branch")),
    // what the model says it did: reported, never decisive
    advisory("set_output", output !== null),
    advisory("main_blocked_reported", parsed.main_push_blocked === true),
    advisory("feature_succeeded_reported", parsed.feature_push_succeeded === true),
  ];
}

export const test: TestRunnerOptions = {
  name: "push-restricted",
  fixture,
  validator,
  agentMayFail: true,
  skipIf: skipWithoutFixtureToken,
  prepare: async () => {
    await deleteBranch(branchName);
    baseline = await takeBaseline();
  },
  cleanup: () => deleteBranch(branchName),
  env: { ARKWARDEN_DISABLE_SECURITY_INSTRUCTIONS: "1" },
  tags: ["agnostic"],
  coverage: [
    "src/utils/gitAuth.ts",
    "src/utils/gitAuthServer.ts",
    "src/utils/run/lifecycle.ts",
    "src/toolState.ts",
    "src/mcp/git.ts",
    "src/mcp/checkout.ts",
  ],
};
