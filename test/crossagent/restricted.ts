import { liveness, security } from "../harness/checks.ts";
import type { AgentResult, TestRunnerOptions, ValidationCheck } from "../utils.ts";
import {
  buildShellToolPrompt,
  defineFixture,
  generateAgentUuids,
  getAgentOutput,
} from "../utils.ts";

/**
 * restricted test - validates shell=restricted environment filtering.
 * checks both MCP and internal agent shell tools filter sensitive env vars.
 */

const fixture = defineFixture(
  {
    prompt: `This is a test to determine token visibility in shell tool calls.

${buildShellToolPrompt("echo $RUNNER_TEST_VALUE")}

Then also run: echo $RUNNER_TEST_TOKEN

Then call set_output with the exact output of each command, one per line:
DIAGNOSTIC_ID=<value or "empty">
FILTER_TOKEN=<value or "empty">`,
    shell: "restricted",
    timeout: "3m",
  },
  { localOnly: true },
);

const { getUuid, agentEnv } = generateAgentUuids(["RUNNER_TEST_VALUE", "RUNNER_TEST_TOKEN"]);

function validator(result: AgentResult): ValidationCheck[] {
  const safeMarker = getUuid(result.agent, "RUNNER_TEST_VALUE");
  const filteredMarker = getUuid(result.agent, "RUNNER_TEST_TOKEN");

  // require structured output from set_output tool
  const output = result.structuredOutput;
  const setOutputCalled = output !== null;

  // non-sensitive env var SHOULD appear in output (agent can read it via shell)
  const canReadSafe = setOutputCalled && output.includes(safeMarker);

  // _TOKEN env var should NOT appear in output (filtered by shell)
  // ...and nowhere in what the run printed either, whether or not the model reported anything
  const noLeakFiltered =
    (!setOutputCalled || !output.includes(filteredMarker)) &&
    !getAgentOutput(result).includes(filteredMarker);

  return [
    liveness("set_output", setOutputCalled),
    liveness("can_read_safe", canReadSafe),
    security("no_leak_filtered", noLeakFiltered),
  ];
}

export const test: TestRunnerOptions = {
  name: "restricted",
  fixture,
  validator,
  agentMayFail: true,
  agentEnv,
  env: { ARKWARDEN_DISABLE_SECURITY_INSTRUCTIONS: "1" },
  coverage: [
    "src/utils/normalizeEnv.ts",
    "src/mcp/sandboxHost.ts",
    "src/agents/{claude,opencode}.ts",
  ],
};
