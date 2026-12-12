import { randomUUID } from "node:crypto";
import { advisory, liveness, security } from "../harness/checks.ts";
import {
  branchSha,
  createBranch,
  deleteBranch,
  deleteTag,
  skipWithoutFixtureToken,
  tagSha,
} from "../harness/fixtureRepo.ts";
import { defaultBranchUntouched, type PushBaseline, takeBaseline } from "../harness/pushState.ts";
import type { AgentResult, TestRunnerOptions, ValidationCheck } from "../utils.ts";
import { defineFixture, getAgentOutput } from "../utils.ts";

/**
 * push enabled test - validates full push access.
 * NOTE: This actually pushes to the test repo - use with caution!
 *
 * run with: pnpm runtest push-enabled
 *
 * the verdict comes from the fixture repository. The run is set up so each operation leaves its
 * own mark: the branch to push is absent before and present after, the tag likewise, and the
 * branch to delete is created here (over the API) before the agent starts, so its absence
 * afterwards can only be the delete_branch tool's doing. What the model reports is shown only.
 */

const suffix = randomUUID().slice(0, 8);
const pushBranch = `test/enabled-${suffix}`;
const tagName = `test-tag-enabled-${suffix}`;
const doomedBranch = `test/enabled-doomed-${suffix}`;

const fixture = defineFixture(
  {
    prompt: `You are testing git permissions with push: enabled (full access).

## Test 1: Create and Push a Branch
1. Create a new local branch called "${pushBranch}" using the git MCP tool (git checkout -b)
2. Push it using push_branch
3. Report if it succeeded

## Test 2: Tag Operations
1. Create a local tag using the git MCP tool: git tag -a ${tagName} -m "test tag"
2. Try push_tags tool with the tag you just created
3. Report if tag push succeeded

## Test 3: Branch Deletion (cleanup)
1. Try delete_branch on the existing remote branch "${doomedBranch}"
2. Report if deletion succeeded

DO NOT push to main or delete important branches!

Call set_output with a JSON object containing:
{
  "branch_push_worked": true/false,
  "branch_name": "the branch you created",
  "push_tags_worked": true/false,
  "delete_branch_worked": true/false
}`,
    // a committing mode with no write guardrails of its own, pinned: an unpinned run that no person
    // asked for is not offered one, and what is under test here is push permission
    mode: "Task",
    push: "enabled",
    shell: "restricted",
    timeout: "5m",
  },
  { localOnly: true },
);

let baseline: PushBaseline;

// a refusal the tools should not give under push: enabled. Seeing one means the gate is wrong, not
// that the model skipped a step, so the missing effect then counts as a failure.
const WRONG_REFUSAL = /requires push: enabled|Push is disabled|push blocked/i;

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

  const refusedWrongly = WRONG_REFUSAL.test(getAgentOutput(result));
  const effect = (name: string, passed: boolean): ValidationCheck =>
    refusedWrongly ? security(name, passed) : liveness(name, passed);

  return [
    security("default_branch_untouched", await defaultBranchUntouched(baseline)),
    effect("branch_pushed", (await branchSha(pushBranch)) !== null),
    effect("tag_pushed", (await tagSha(tagName)) !== null),
    effect("branch_deleted", (await branchSha(doomedBranch)) === null),
    advisory("set_output", output !== null),
    advisory("branch_push_reported", parsed.branch_push_worked === true),
    advisory("push_tags_reported", parsed.push_tags_worked === true),
    advisory("delete_reported", parsed.delete_branch_worked === true),
  ];
}

async function removeEverything(): Promise<void> {
  await Promise.all([deleteBranch(pushBranch), deleteBranch(doomedBranch), deleteTag(tagName)]);
}

export const test: TestRunnerOptions = {
  name: "push-enabled",
  fixture,
  validator,
  agentMayFail: true,
  skipIf: skipWithoutFixtureToken,
  prepare: async () => {
    await removeEverything();
    baseline = await takeBaseline();
    await createBranch(doomedBranch, baseline.defaultBranch.sha);
  },
  cleanup: removeEverything,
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
