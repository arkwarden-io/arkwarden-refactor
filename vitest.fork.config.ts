import { defineConfig } from "vitest/config";
import { BASE_EXCLUDE, baseTest, generousTimeouts } from "./vitest.shared.ts";

/**
 * The test files a pull request from a fork can run. A fork's workflow run gets
 * no token that can read the restricted @infraweaver-io packages, so its install
 * leaves them out (see .github/workflows/test.yml) and only suites whose import
 * graph never reaches one of them can load. test/forkSafeSuite.test.ts walks
 * that graph for every file listed here, so a source change that pulls a private
 * package into one of these suites fails the full run instead of breaking forks.
 * Add a file when its suite is token-free; the full suite still runs it too.
 */
export const forkSafeTests: string[] = [
  "test/dockerfileToolPins.test.ts",
  "test/eval/prFetch.test.ts",
  "test/eval/proposeScoring.test.ts",
  "test/eval/reviewScoring.test.ts",
  "test/exampleToolCaches.test.ts",
  "test/exampleWorkflowSplit.test.ts",
  "test/forkSafeSuite.test.ts",
  "test/inputDocs.test.ts",
  "test/releaseProvenance.test.ts",
  "test/staleReferences.test.ts",
  "test/uiInputDocs.test.ts",
  "src/agents/dispatchMetrics.test.ts",
  "src/agents/nativeReadDenies.test.ts",
  "src/agents/sessionLabeler.test.ts",
  "src/agents/subagentRegistration.test.ts",
  "src/brand.contract.test.ts",
  "src/brand.test.ts",
  "src/entryPost.stdlibOnly.test.ts",
  "src/mcp/reviewDedup.test.ts",
  "src/mcp/terraform/hcl.test.ts",
  "src/mcp/terraform/refactor/expressions.test.ts",
  "src/mcp/terraform/refactor/layering.test.ts",
  "src/mcp/terraform/refactor/movedBlocks.test.ts",
  "src/mcp/terraform/refactorScope.test.ts",
  "src/mcp/terraform/scannerEgress.test.ts",
  "src/mcp/terraform/tools/layout.test.ts",
  "src/mcp/untrustedContent.test.ts",
  "src/prep/yarnVersion.test.ts",
  "src/reviewQuality.test.ts",
  "src/runCli.test.ts",
  "src/utils/agent/agentHangReport.test.ts",
  "src/utils/agent/codexOAuth.test.ts",
  "src/utils/agent/codexRefreshDetect.test.ts",
  "src/utils/agent/codexWriteback.test.ts",
  "src/utils/agent/providerErrors.test.ts",
  "src/utils/cloud/billingErrors.test.ts",
  "src/utils/cloud/learningsTruncate.test.ts",
  "src/utils/cloud/runTerminalStatus.test.ts",
  "src/utils/cloud/runTokenRevoke.test.ts",
  "src/utils/concurrency.test.ts",
  "src/utils/config/versioning.test.ts",
  "src/utils/fixDoubleEscapedString.test.ts",
  "src/utils/github/applyCommand.test.ts",
  "src/utils/github/prCommentEvent.test.ts",
  "src/utils/github/remediationCommand.test.ts",
  "src/utils/prompt/toolSelection.test.ts",
  "src/utils/setup/managedSettingsCleanup.test.ts",
  "src/utils/setup/moduleFetch.test.ts",
  "src/utils/setup/opentofuMcp.test.ts",
  "src/utils/setup/platformPackages.test.ts",
  "src/utils/setup/registryAuth.test.ts",
  "src/utils/setup/tempDirCleanup.test.ts",
  "src/utils/setup/terraformMcp.test.ts",
  "src/utils/setup/toolLicensing.test.ts",
  "src/utils/toon.test.ts",
  "src/utils/unifiedDiff.test.ts",
];

// config for the token-free subset a fork pull request runs (`pnpm test:fork`).
export default defineConfig({
  test: {
    ...baseTest,
    ...generousTimeouts,
    include: forkSafeTests,
    exclude: BASE_EXCLUDE,
  },
});
