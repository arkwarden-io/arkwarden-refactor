import { defineConfig } from "vitest/config";
import { BASE_EXCLUDE, baseTest, generousTimeouts } from "./vitest.shared.ts";

// Vitest config used ONLY by Stryker mutation runs (see stryker.config.json).
//
// `tsconfigFile` there names a file that does not exist, on purpose. Stryker
// rewrites the tsconfig it is pointed at (to fix `extends`/`references` inside
// its sandbox) through the `typescript` compiler API, and TypeScript 7 — the
// Go port this repo typechecks with — has no compiler API, so the rewrite
// crashes before a single mutant runs. Vitest resolves TypeScript through
// esbuild and never reads that file, so skipping the rewrite costs nothing.
// Identical to vitest.config.ts minus coverage (Stryker does its own
// instrumentation) and minus the test files that are red on a Windows dev
// host (POSIX signals, /bin/bash, env-var case) — Stryker refuses to start
// from a non-green baseline. None of those test the modules listed in
// `mutate`, so excluding them does not inflate the mutation score. The
// git end-to-end files are excluded for a different reason: they chdir into
// real clones, and Stryker runs Vitest in worker threads, which refuse
// `process.chdir()`. They drive git.ts and the push gate through real git;
// the unit tests of those modules still run, so their mutants are still
// judged, only without these end-to-end kills.
//
// `reporters` is pinned because Vitest adds its `github-actions` reporter by
// default whenever GITHUB_ACTIONS=true, and Stryker starts one Vitest run per
// mutant. That reporter appends a "Vitest Test Report" to $GITHUB_STEP_SUMMARY
// on EVERY run and prints `::error` annotations for every failing test — and a
// failing test is exactly what a killed mutant looks like. Thousands of
// appended reports pushed the step summary past GitHub's 1 MiB limit, and the
// annotations surfaced killed mutants' assertions as if they were real failures.
export default defineConfig({
  test: {
    ...baseTest,
    ...generousTimeouts,
    reporters: ["default"],
    exclude: [
      ...BASE_EXCLUDE,
      "**/*.main.test.ts",
      "src/utils/normalizeEnv.test.ts",
      "src/utils/agent/agent.test.ts",
      "src/utils/setup/setup.test.ts",
      // chdir into real clones, which worker threads refuse
      "src/mcp/checkout.git.test.ts",
      "src/mcp/guardrails/binaryViews.git.test.ts",
      "src/mcp/guardrails/reviewFindings.test.ts",
      "src/mcp/guardrails/secretReferences.git.test.ts",
      "src/mcp/guardrails/quotedPaths.git.test.ts",
      "src/mcp/guardrails/secretScanCommits.git.test.ts",
      "src/mcp/guardrails/nonAsciiPaths.git.test.ts",
      "src/mcp/guardrails/registryMoves.git.test.ts",
      "src/mcp/gitHookExec.test.ts",
      "test/deterministic/dependencyInstall.test.ts",
      "test/deterministic/gitNativeWrite.test.ts",
      "test/deterministic/pushGate.test.ts",
    ],
  },
});
