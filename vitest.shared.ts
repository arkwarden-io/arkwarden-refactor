import type { ViteUserConfig } from "vitest/config";

type TestConfig = NonNullable<ViteUserConfig["test"]>;

/** exclusions every config needs, regardless of which suites it selects. */
/** `.siblings` is where CI checks the sibling repos out (see test.yml); their tests are theirs to run. */
export const BASE_EXCLUDE: string[] = [
  "**/node_modules/**",
  "**/.temp/**",
  "**/.pnpm-store/**",
  "**/.siblings/**",
];

/** runtime + setup shared by all three configs (default, main-only, Stryker). */
export const baseTest = {
  globals: true,
  environment: "node",
  globalSetup: ["./vitest.global-setup.ts"],
  setupFiles: ["./vitest.setup.ts"],
  // The namespace runner and what it is made of (`@arkwarden/sandbox`: runner, seal, network, egress
  // proxy, host, home, shell environment, credential cover) are run as source, as the code they
  // replaced was: `vi.resetModules` then gives each test a runner with fresh state (the sandbox
  // method and repo root it caches, the network policy and proxy, the installed host), and
  // `vi.mock("node:child_process")` reaches the processes the runner starts. An externalised
  // module keeps its state for the whole file. The scanner package (`@arkwarden/scan`) runs through
  // vitest's module runner as well, so a test's `vi.mock("node:child_process")` (the fake scanner
  // binaries) reaches the scanner's own subprocess calls. The rest of the packages stay external.
  server: {
    deps: {
      inline: [
        /@arkwarden\/sandbox\/dist\/(allowList|egressProxy|gitExec|home|host|network|runner|seal|shell|shellEnv|trustedBinary|workspaceCredentials)\.js/,
        /@arkwarden\/scan/,
      ],
    },
  },
} satisfies TestConfig;

/**
 * The default 5s is too tight for the I/O-bound suites (real git in the
 * refactor equivalence tests, filesystem skill installs, scanner subprocesses)
 * when a full parallel run — or Stryker's instrumented concurrent runners —
 * saturates the machine: a test that finishes in well under a second in
 * isolation can be starved past 5s and fail with a false "timed out". Generous
 * headroom removes that without masking real hangs (a truly stuck test still
 * fails, just after 30s) and costs nothing on the green path.
 */
export const generousTimeouts = {
  testTimeout: 30_000,
  hookTimeout: 30_000,
} satisfies TestConfig;
