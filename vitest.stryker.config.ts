import { defineConfig } from "vitest/config";
import { BASE_EXCLUDE, baseTest, generousTimeouts } from "./vitest.shared.ts";

// Vitest config used ONLY by Stryker mutation runs (see stryker.config.json).
// Identical to vitest.config.ts minus coverage (Stryker does its own
// instrumentation) and minus the test files that are red on a Windows dev
// host (POSIX signals, /bin/bash, env-var case) — Stryker refuses to start
// from a non-green baseline. None of the excluded files test the modules
// listed in `mutate`, so the exclusion does not inflate the mutation score.
export default defineConfig({
  test: {
    ...baseTest,
    ...generousTimeouts,
    exclude: [
      ...BASE_EXCLUDE,
      "**/*.main.test.ts",
      "src/utils/normalizeEnv.test.ts",
      "src/utils/agent/agent.test.ts",
      "src/utils/setup/setup.test.ts",
      "src/utils/subprocess.test.ts",
    ],
  },
});
