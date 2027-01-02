# Mutation testing

Moved out of `AGENTS.md`; read it before running or changing the Stryker configs.

Both configs cover the same forty-five security-critical source
files (twenty-nine `mutate` entries; the guardrails glob is seventeen files). The sandbox files that were
among them (the runner, its network, egress proxy and credential cover) moved to `@arkwarden/sandbox`,
and the baseline, delta, trigger-trust and scanner-network modules to `@arkwarden/scan`; both packages
mutate them in their own configs. The first forty-four-file run, before those moves, is
unmeasured: the thirty-one files before it were ≈7 500 mutants, and `mutation.yml`'s timeout was raised for the growth. `tsconfigFile` names a file that does not exist in both, because Stryker's
tsconfig rewrite needs the TypeScript compiler API and TypeScript 7 has none (see
`vitest.stryker.config.ts`). A mutant that SURVIVES is a line no test would notice changing;
the report is in `reports/mutation/`.

- **`pnpm test:mutation`** (`stryker.config.json`, the vitest runner) is the fast path, and
  it only works because of `patches/@stryker-mutator__vitest-runner@10.0.0.patch`. Unpatched,
  the runner builds each mutant's `testNamePattern` from names joined with a space while
  Vitest 5 matches `fullTestName`, joined with `" > "` — every test is skipped, every mutant
  scores `Survived`, and the footer prints `Ran 0.00 tests per mutant on average` with nothing
  warning (the runner declares `vitest >=2.0.0`). The patch changes the two joins. With it,
  the modules score a real percentage. If a score ever reads 0.00% again, suspect the patch
  first; when an upstream release fixes the separator, bump and delete the patch.
- **`pnpm test:mutation:slow`** (`stryker.command.config.json`) is the cross-check that does
  not depend on the patch. The command runner re-runs the whole suite per mutant — roughly 70s
  each, so scope it with `--mutate <file>`. `coverageAnalysis` must be `off` for this runner,
  which forbids `ignoreStatic`, so it also reports static mutants.
- Stryker's vitest runner uses worker threads, where `process.chdir()` throws — a suite that
  needs a working directory passes it in (`payload.cwd`) rather than chdir'ing. That still
  holds for whichever runner is used.
