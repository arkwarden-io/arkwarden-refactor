# arkwarden-refactor — ArkWarden Refactor

TypeScript ESM GitHub Action + CLI, bundled with esbuild, **pnpm**, Biome, Vitest,
Stryker mutation testing, Docker for local dogfooding. AGPL-3.0-or-later. Sibling repo:
`../arkwarden-cloud` (ArkWarden Cloud). Node **24**, pnpm **11** (`engines`).

**Package manager is pnpm here, npm in the Cloud repo** — intentional, not drift.
Install with `pnpm install --frozen-lockfile`.

**Releases are automated by release-please** (`.github/workflows/release.yml`).
Conventional-Commit prefixes DERIVE the version — merging the release PR on `main`
cuts the tag, publishes to npm via OIDC trusted publishing, and moves the `vN` /
`vN.M` float tags. Never hand-edit `version` in package.json, `CHANGELOG.md` or
`.release-please-manifest.json`; release-please owns all three. Consumers pin
`@v0.2` (the MINOR float; a `v0` float exists too) — pre-1.0 a breaking change bumps the minor, so `@v0`
would drag them across breaking changes. The dogfood workflow runs the Action as `uses: ./`
(the checked-out commit), never `@main`. The release's `build` job (install, build, SBOM, pack) has
read-only scopes; only `publish` holds the OIDC capability and it runs no install or build.
Dependencies come from **Dependabot** (`.github/dependabot.yml`), not Renovate.
Required secrets/PATs and the recovery lever for stuck releases: `docs/RELEASING.md`.

**`biome ci` (`pnpm lint:ci`) is enforced in CI, formatting included.** `.gitattributes` sets
`eol=lf`, so a CRLF checkout is not a cause of formatting errors. Format only what you changed;
never run a tree-wide formatter.

**Pins that must actually pin.** The Dockerfile installs node, gh, terraform, tflint and trivy from
release assets with a pinned version AND a sha256 check, never `curl | sh` (the test rejects a
script pipe); checkov needs `==`. Fetching a pinned URL is not always pinning the TOOL (a floating
installer silently yields latest), so a build-time assertion fails the image if any tool resolves
off-pin; keep it. `.github/workflows/docker-build.yml` builds the image when the Dockerfile changes, and `test/dockerfileToolPins.test.ts` keeps its versions equal to the CI workflows and the README template.

**Shared code lives in `../arkwarden-packages` (`@arkwarden/*`).** Import it DIRECTLY, by
per-module subpath — `@arkwarden/core/retry`, `@arkwarden/sandbox/shell`,
`@arkwarden/ci/diffCoverage`. Never re-export a package module from a `src/utils/*` file just to
give it a local name; that indirection was removed on purpose. Subpaths (not the `.` barrel) are the
house style because `vi.mock` names a whole module: two barrel mocks in one test file collide on the
same specifier, and a `{ $: … }` factory over the barrel would blank out `spawn` for the rest of the
graph.

A `#app/*` module is warranted only when it BINDS something the package deliberately refuses to own —
a brand constant or an injected seam. Those that exist: `utils/{env,normalizeEnv,redact,version,
packageManager,rangeDiff,keylessOidc,activity}`, `mcp/terraform/{signing,keyless,
eidas}`, `agents/writePolicy` and `commands/verifyEvidence`. **Fix shared behaviour in the package, not in the
binding** — adding logic to an adapter re-forks the code the packages exist to de-duplicate.

**The scanner is `@arkwarden/scan`, and nothing of it is defined here.** The gate scan, the scanners and
their sandbox, the native rules, the baseline and delta, the suppression review, tree and trigger trust
(`markRunStartedByOutsider` included), tool integrity, SARIF and the findings all live in that package, and
this repository reaches them only through `src/scan/index.ts`, a re-exports-only adapter.
`pnpm check:scan-boundary` fails on a scanner module that comes back under `src/`, on an import of the
package that goes around the adapter, and on a second definition of a name the package exports. A fix to
scanner behaviour goes into the package and arrives here as a version bump; the package's `internal/*`
subpaths have no semver guarantee, so a rename there is absorbed in the adapter. What stays here is built on
the package's exports: the assessment (`akw assess`, deprecated), the crosswalk and frameworks, Cyber Essentials,
plan drift, the Prowler OCSF reader, the verification status and the repository visibility reader.

**Not everything moves, and that is deliberate.** `utils/github.ts`, `agents/{gateServer,
claudePretoolGate}`, `buildWritePolicy`, the BYOK/managed model resolution path, the comment
composers and `billingErrors` all stay here on purpose — harness-bound, product copy, or blocked by
the entrypoint rule below. Each stays for one of those reasons. Extract
where it is specifically useful; don't add a stub or a re-export to make the set look complete.

**The guardrail boundary is security-critical.** `globToRegex` has ONE definition, in
`@arkwarden/sandbox/glob`, because it is embedded verbatim into the standalone gate scripts via
`Function.prototype.toString` — the push-time and write-time gates must compile identical regexes, so
a second copy is a hole, not duplication. And `publishWritePolicy` takes a THUNK so policy derivation
runs inside its try/catch: `resolveRepoRoot()` can throw and `select_mode` must never fail a run.

Three consequences: (1) `#app/utils/log` calls `setLogger()` at import time, which is what makes
package output reach the job log — don't remove it, and don't add `"sideEffects": false` (esbuild
would drop it and `src/utils/redact.ts`'s `registerTokenPrefix` call, leaking `akw_` tokens in
cleartext). (2) `src/entry.ts` / `src/entryPost.ts` run via `node entry.ts` with NO node_modules, so
their transitive graph must stay free of `@arkwarden/*` — `pnpm check:entrypoints` enforces it, and
also that no file named like one of the sandbox runner's (`shell.ts`, `sandboxSeal.ts`, `shellNetwork*.ts`,
`shellEgressProxy.ts`, `shellEnv.ts`, `shellHome.ts`, `workspaceCredentials.ts`) comes back under `src/`:
the runner is `@arkwarden/sandbox`, and `src/mcp/sandboxHost.ts` is the one place this Action binds it.
(3) The packages install from **public npm** (`@arkwarden/*`) as ordinary `^0.1.x` ranges, with no
registry auth locally or in CI. The sibling checkout is NOT needed to install or build. To
develop against unreleased package changes, temporarily flip a specifier back to
`link:../arkwarden-packages/packages/<name>` — but never commit that.

**Hand-synced with the Cloud repo — change one, change both:**

- ~~`src/mcp/frameworks.ts` ⇄ UI `src/domain/crosswalk/pack.ts`~~ — **retired.** The
  framework registry is `@arkwarden/crosswalk`; this module attaches only its own
  `reviewed` dates and throws on a framework the package does not carry.
  `contracts/frameworks.json` stays as an acceptance test on the installed package —
  and because the package's own suite reads THIS checkout's copy, so deleting it
  narrows that suite silently. An Action entry with no Cloud pack rows still goes in
  the fixture's `engine_only` list.
- ~~`src/utils/cloud/cloudReport.ts` ⇄ UI `src/domain/wire/schemas.ts`~~ — **retired.** Both
  sides build their enums, field lists and caps from `@arkwarden/report-contract`;
  `contracts/report-wire.json` is gone from both repos. **Applying the Cloud side FIRST
  is unchanged**: the server rejects a value its enum does not carry, and a report is a
  full snapshot, so a drift 400s every customer's run at once. Order is Cloud → package
  → Action. The Action no longer forks `capWire`: `cloudReport.ts` imports it (and
  `WIRE_LIMITS`) from `@arkwarden/report-contract/limits`, which carries the `…`
  marker.
- `run.review` + the `terraformcodereview` mode (`buildReviewReportBody` in
  `src/utils/cloud/cloudReport.ts`) ⇄ UI `PR_REVIEW_MODES` in
  `src/application/api/report-ingest-core.ts`. A review report is PR-scoped and carries
  no findings; the Cloud skips the repo's findings snapshot and posture ONLY for a mode in
  that set. Sending a review-shaped report under any other mode replaces the repo's
  findings with an empty snapshot, so a new PR-review mode goes into that set first.
- `examples/terraform-code-review.yml` + `examples/terraform-code-review-apply.yml` ⇄ UI
  `reviewWorkflowYaml` / `applyWorkflowYaml` in `src/components/app/workflow-snippet.tsx`
  and the TerraformCodeReview section of the docs modes page. The Cloud copies are the
  tokenless (App) form of the same two workflows: keep the triggers, the gate step, the
  apply command's `if:` and the absence of a `paths:` filter (the check is meant to be
  required) in step. `docs/terraform-code-review.md` and that docs section describe the same
  behaviour (what the scanners decide vs what the model writes): a behaviour change updates both.
- `contracts/cloud-suppressions.arkwarden.yml` — committed in BOTH repos; see
  `contracts/README.md`.
- ~~`src/mcp/terraform/policyAuthor.ts` ⇄ UI `src/domain/policy/policy-rule-spec.ts`~~ —
  **retired.** The rule-spec semantics are `@arkwarden/policy-spec`; this module
  keeps only the emitters (Rego, tfpolicy HCL, plan fixture). The theme vocabulary came
  with it — `authorPolicy` advertises `CROSSWALK_THEMES`, and `crosswalk.test.ts` pins
  it against this Action's `THEME_TO_NIST` keys, which is what turns a theme into a
  control citation. `contracts/policy-rule-selftest.json` stays for the same two reasons
  as `frameworks.json`.
- `src/brand.ts` `DOC_LINKS` ⇄ UI `src/app/[locale]/(marketing)/docs/{models,
  configuration}/page.tsx` heading ids — the deep links this Action prints into
  CI logs and PR comments. Pinned from both sides by `contracts/doc-links.json`;
  the UI also keeps 308 redirects for the short URLs older releases printed, and
  that list is append-only (those URLs live on in PR comments already sent).
  The reader of one of these links is by definition already stuck, so a 404 is
  the worst possible moment to fail them.
- After editing `action.yml`: run `pnpm docs:inputs` AND `pnpm docs:ui-inputs` (the
  latter writes into the sibling UI checkout). `pnpm check:docs` gates the former.
  After a release, `pnpm docs:ui-inputs` also moves the UI's `ACTION_REF` pin to the
  new tag's commit (see `docs/RELEASING.md`).

**Mutation testing.** Both configs cover the same thirty-three security-critical source
files (twenty-nine `mutate` entries; the guardrails glob is five files). The sandbox files that were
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

**Before committing:** `pnpm typecheck && pnpm lint:ci && pnpm check:entrypoints && pnpm check:docs && pnpm check:readme-i18n && pnpm test:coverage && pnpm build`.
Editing `README.md` invalidates the i18n stamp — re-review `docs/i18n/README.*.md`,
then `node scripts/check-readme-i18n.ts --stamp`.

<!-- gitnexus:start -->
<!-- gitnexus:keep -->
## GitNexus

Indexed as **arkwarden-refactor**. The MCP tools (`query`, `context`, `impact`, `trace`,
`explain`, `rename`, `detect_changes`) and the `gitnexus-*` skills are available; use them when a
question is about call graphs, blast radius or execution flow rather than text.

Worth reaching for `impact({target, direction: "upstream"})` before editing a symbol with many
callers, and `rename` instead of find-and-replace. Index stale? `node .gitnexus/run.cjs analyze`.
<!-- gitnexus:end -->
