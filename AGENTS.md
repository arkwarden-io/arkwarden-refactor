# arkwarden-refactor — ArkWarden Refactor

TypeScript ESM GitHub Action + CLI, bundled with esbuild, **pnpm**, Biome, Vitest,
Stryker mutation testing, Docker for local dogfooding. AGPL-3.0-only. Sibling repo:
`../arkwarden-cloud` (ArkWarden Cloud). Node **24**, pnpm **11** (`engines`).

**Package manager is pnpm here, npm in the Cloud repo** — intentional, not drift.
Install with `pnpm install --frozen-lockfile`.

**Releases are automated by release-please** (`.github/workflows/release.yml`).
Conventional-Commit prefixes DERIVE the version — merging the release PR on `main`
cuts the tag, publishes to npm via OIDC trusted publishing, and moves the `vN` /
`vN.M` float tags. Never hand-edit `version` in package.json, `CHANGELOG.md` or
`.release-please-manifest.json`; release-please owns all three. Consumers pin
an exact tag or a commit SHA; the release PR writes the new version into every documented `uses:` line
(marked `x-release-please-version`, file listed in `extra-files`). The dogfood workflow runs the Action as `uses: ./`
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
scanner behaviour goes into the package and arrives here as a version bump; the package's subpaths
(`gate`, `baseline`, `host`, `process` and the rest) follow its semver, so a rename there is absorbed in the adapter. What stays here is built on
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

**Hand-synced with the Cloud repo — change one, change both.** Before editing `action.yml`, `src/brand.ts`, `src/utils/cloud/cloudReport.ts`, the review report mode, `examples/terraform-code-review*.yml` or anything under `contracts/`, read [`docs/cloud-sync.md`](docs/cloud-sync.md).

**Mutation testing** (`pnpm test:mutation`, its patched vitest runner, and the slow cross-check): read [`docs/mutation-testing.md`](docs/mutation-testing.md) before running it or touching the Stryker configs.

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
