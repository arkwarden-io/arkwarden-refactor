/**
 * shared coverage / glob plumbing for the matrix builder.
 *
 * every test (`crossagent/`, `agnostic/`) and every provider entry
 * (`providers.ts`) declares a `coverage` array of repo-relative globs. on a PR
 * push, the `changes` job feeds the changed-file list into `matrix.ts`, which
 * intersects each entry's globs against the diff and emits only the entries
 * that need to run.
 *
 * `ALWAYS_RUN_ALL` is the escape hatch: any change to a file matched here
 * forces the full matrix (every test, every flagship, every alias). it
 * captures cross-cutting infrastructure where fan-out is unpredictable —
 * agent loader, MCP server boot, test runner itself. if a per-test glob
 * goes stale, this list and the on-`main`-full-matrix policy are the safety
 * nets — there's no completeness lint.
 *
 * `coverage` is optional on tests/providers; missing = always run (treat as
 * "any code change touches me"). default to defensive — opt into precision
 * by adding globs.
 */

import { globToRegex } from "@infraweaver-io/sandbox/glob";

/** patterns that, when matched by any changed file, force the full matrix. */
export const ALWAYS_RUN_ALL: string[] = [
  // agent loader + cross-agent shared code
  "src/agents/shared.ts",
  "src/agents/index.ts",
  "src/agents/postRun.ts",
  // test harness — changing these can affect every test
  "test/run.ts",
  "test/utils.ts",
  "test/matrix.ts",
  "test/list-aliases.ts",
  "test/coverage.ts",
  "test/providers.ts",
  // boot + lifecycle
  "src/main.ts",
  "src/index.ts",
  "src/cli.ts",
  "src/utils/setup/setup.ts",
  "src/utils/setup/install.ts",
  "src/utils/run/runFixture.ts",
  "src/utils/globals.ts",
  // local docker container plumbing (changes invalidate every test's environment)
  "Dockerfile",
  "docker-entrypoint.sh",
  "docker.ts",
  // MCP orchestrator (every test runs through it)
  "src/mcp/server.ts",
  "src/mcp/shared.ts",
  // dependency graph
  "package.json",
  "pnpm-lock.yaml",
  // workflow itself
  ".github/workflows/test.yml",
];

/**
 * expand a single brace group like `{a,b,c}` into an array of patterns.
 *
 * intentionally minimal: nested braces (`{a,{b,c}}`) and escaped braces are
 * NOT supported — coverage globs in this repo only need flat brace groups
 * (`{claude,opencode}.ts`). add complexity if a real use case emerges.
 */
function expandBraces(pattern: string): string[] {
  const m = pattern.match(/\{([^{}]+)\}/);
  if (!m || m.index === undefined) return [pattern];
  const before = pattern.slice(0, m.index);
  const after = pattern.slice(m.index + m[0].length);
  const opts = m[1]!.split(",");
  return opts.flatMap((opt) => expandBraces(`${before}${opt}${after}`));
}

/**
 * does any path in `paths` match any glob in `patterns`?
 *
 * glob → RegExp compilation is the ONE shared definition in
 * `@infraweaver-io/sandbox/glob` (also embedded into the write gates), not a
 * local copy: a second matcher with subtly different `**` semantics would
 * silently change which matrix entries run. note `**\/x` matches a root-level
 * `x` too (the `**\/` prefix means "zero or more leading dirs").
 */
export function anyMatch(paths: string[], patterns: string[]): boolean {
  if (patterns.length === 0) return false;
  const regexes = patterns.flatMap((p) => expandBraces(p)).map(globToRegex);
  return paths.some((path) => regexes.some((r) => r.test(path)));
}

/**
 * decide whether an entry runs given changed files + its coverage globs.
 *
 * three short-circuits:
 *   1. `full` flag (e.g. main pushes, workflow_dispatch) → always run
 *   2. any changed file matches `ALWAYS_RUN_ALL` → run everything
 *   3. coverage missing or empty on the entry → run (defensive default)
 *
 * otherwise: run iff any changed file matches the entry's coverage globs.
 *
 * `coverage: []` is treated identically to `coverage: undefined` to avoid the
 * footgun where a future test author intends "skip on PRs" by passing an
 * empty array — silently skipping CI on every PR is worse than always running.
 */
export type ShouldRunInput = {
  changedFiles: string[];
  coverage: string[] | undefined;
  full: boolean;
};

export function shouldRun(input: ShouldRunInput): boolean {
  if (input.full) return true;
  if (anyMatch(input.changedFiles, ALWAYS_RUN_ALL)) return true;
  if (input.coverage === undefined || input.coverage.length === 0) return true;
  return anyMatch(input.changedFiles, input.coverage);
}
