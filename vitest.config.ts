import { defineConfig } from "vitest/config";
import { BASE_EXCLUDE, baseTest, generousTimeouts } from "./vitest.shared.ts";

export default defineConfig({
  test: {
    ...baseTest,
    ...generousTimeouts,
    exclude: [
      ...BASE_EXCLUDE,
      // Stryker copies the whole repo (tests included) into per-run sandboxes;
      // sweeping them re-runs every suite N extra times against stale code.
      "**/.stryker-tmp/**",
      // *.main.test.ts files run only on main (e.g. catalog drift against
      // models.dev + OpenRouter). run them via `pnpm test:catalog`, which
      // points at vitest.main.config.ts.
      "**/*.main.test.ts",
    ],
    // Coverage is opt-in (only collected with `--coverage`, i.e. `pnpm
    // test:coverage`) so the default `pnpm test` run stays fast.
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "html"],
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/__fixtures__/**", "src/skills/**"],
      // Still emit the report when some tests fail (e.g. the OS-specific suites
      // that only pass on Linux CI) so the threshold gate is always evaluated.
      reportOnFailure: true,
      // Floor set just below the baseline (2026-08-13: stmts 90.9%, branches
      // 83.6%, funcs 92.7%, lines 91.9%) so coverage can't silently backslide.
      // Raise as coverage improves.
      //
      // The gate earned its keep: it went RED after the end-of-run lifecycle was
      // extracted out of main.ts into `utils/runLifecycle.ts` + `utils/run.ts`
      // with no tests of their own, which is exactly the backslide it exists to
      // catch. Those now have unit suites; do NOT lower these numbers to make a
      // red run green — the red run is the signal.
      //
      // The residual gap is concentrated in OS-conditional arms (win32/darwin),
      // defensive guards on states the public API can't produce, `satisfies
      // never` exhaustiveness arms, and `src/utils/run/runFixture.ts` (the local
      // `pnpm dev:run` fixture runner, exercised by using it).
      thresholds: {
        statements: 90,
        branches: 82,
        functions: 90,
        lines: 91,
      },
    },
  },
});
