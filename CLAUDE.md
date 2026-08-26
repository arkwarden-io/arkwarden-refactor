## This repo (infraweaver-action — the engine)

TypeScript ESM GitHub Action + CLI, bundled with esbuild, **pnpm**, Biome, Vitest,
Stryker mutation testing, Docker for local dogfooding. AGPL-3.0. Sibling repo:
`../infraweaver-ui` (Infraweaver Cloud). Node **24**, pnpm **11** (`engines`).

**Package manager is pnpm here, npm in the Cloud repo** — intentional, not drift.
Install with `pnpm install --frozen-lockfile`.

**Releases are automated by release-please** (`.github/workflows/release.yml`).
Conventional-Commit prefixes DERIVE the version — merging the release PR on `main`
cuts the tag, publishes to npm via OIDC trusted publishing, and moves the `vN` /
`vN.M` float tags. Never hand-edit `version` in package.json, `CHANGELOG.md` or
`.release-please-manifest.json`; release-please owns all three. Consumers pin
`@v0.3` (the MINOR float) — pre-1.0 a breaking change bumps the minor, so `@v0`
would drag them across breaking changes. Only the dogfood workflow uses `@main`.
Dependencies come from **Dependabot** (`.github/dependabot.yml`), not Renovate.
Required secrets/PATs and the recovery lever for stuck releases: `docs/RELEASING.md`.

**`biome lint` is enforced in CI; the FORMATTER is not.** This tree predates the
current formatter config (`biome ci` reports ~376 errors across ~400 files). Never
run `biome check --write` / `pnpm format` over the whole tree — it rewrites hundreds
of unrelated files on a CRLF checkout. Format only what you changed.

**Pins that must actually pin.** The Dockerfile's scanner installers default to
floating-latest and take their version out-of-band: tflint reads `$TFLINT_VERSION`
from the ENVIRONMENT (it must be `export`ed onto the child), trivy takes the tag as a
trailing positional arg, checkov needs `==`. Pinning the install SCRIPT is not
pinning the TOOL. A build-time assertion now fails the image if any tool resolves
off-pin; keep it.

**Shared code lives in `../infraweaver-packages` (`@infraweaver-io/*`).** Import it DIRECTLY, by
per-module subpath — `@infraweaver-io/core/retry`, `@infraweaver-io/sandbox/shell`,
`@infraweaver-io/ci/diffCoverage`. Never re-export a package module from a `src/utils/*` file just to
give it a local name; that indirection was removed on purpose. Subpaths (not the `.` barrel) are the
house style because `vi.mock` names a whole module: two barrel mocks in one test file collide on the
same specifier, and a `{ $: … }` factory over the barrel would blank out `spawn` for the rest of the
graph.

A `#app/*` module is warranted only when it BINDS something the package deliberately refuses to own —
a brand constant or an injected seam. Those that exist: `utils/{env,normalizeEnv,redact,version,
packageManager,rangeDiff,keylessOidc,activity}`, `mcp/terraform/{signing,keyless,toolchainIntegrity,
eidas}`, `agents/writePolicy` and `commands/verifyEvidence`. **Fix shared behaviour in the package, not in the
binding** — adding logic to an adapter re-forks the code the packages exist to de-duplicate. Full
seam list: `../docs/SHARED-PACKAGES.md` §6.1 (workspace-level, not in this repo).

**Not everything moves, and that is deliberate.** `utils/github.ts`, `agents/{gateServer,
claudePretoolGate}`, `buildWritePolicy`, the BYOK/managed model resolution path, the comment
composers and `billingErrors` all stay here on purpose — harness-bound, product copy, or blocked by
the entrypoint rule below. `../docs/SHARED-PACKAGES.md` §0 records the reason per module. Extract
where it is specifically useful; don't add a stub or a re-export to make the set look complete.

**The guardrail boundary is security-critical.** `globToRegex` has ONE definition, in
`@infraweaver-io/sandbox/glob`, because it is embedded verbatim into the standalone gate scripts via
`Function.prototype.toString` — the push-time and write-time gates must compile identical regexes, so
a second copy is a hole, not duplication. And `publishWritePolicy` takes a THUNK so policy derivation
runs inside its try/catch: `resolveRepoRoot()` can throw and `select_mode` must never fail a run.

Three consequences: (1) `#app/utils/log` calls `setLogger()` at import time, which is what makes
package output reach the job log — don't remove it, and don't add `"sideEffects": false` (esbuild
would drop it and `src/utils/redact.ts`'s `registerTokenPrefix` call, leaking `iwvr_` tokens in
cleartext). (2) `src/entry.ts` / `src/entryPost.ts` run via `node entry.ts` with NO node_modules, so
their transitive graph must stay free of `@infraweaver-io/*` — `pnpm check:entrypoints` enforces it.
(3) The packages install from **GitHub Packages** (restricted scope) as ordinary `^0.1.x` ranges —
the repo `.npmrc` maps the scope to `npm.pkg.github.com`. Locally, auth comes from `~/.npmrc` (a
classic PAT with `read:packages`); in CI each workflow's own `GITHUB_TOKEN` authenticates
(`packages: read` + setup-node `registry-url`/`scope`), because every package grants this repo read
access under "Manage Actions access". The sibling checkout is NOT needed to install or build. To
develop against unreleased package changes, temporarily flip a specifier back to
`link:../infraweaver-packages/packages/<name>` — but never commit that.

**Hand-synced with the Cloud repo — change one, change both:**

- ~~`src/mcp/frameworks.ts` ⇄ UI `src/features/crosswalk/pack.ts`~~ — **retired.** The
  framework registry is `@infraweaver-io/crosswalk`; this module attaches only its own
  `reviewed` dates and throws on a framework the package does not carry.
  `contracts/frameworks.json` stays as an acceptance test on the installed package —
  and because the package's own suite reads THIS checkout's copy, so deleting it
  narrows that suite silently. An engine entry with no Cloud pack rows still goes in
  the fixture's `engine_only` list.
- ~~`src/utils/cloud/cloudReport.ts` ⇄ UI `src/features/api/schemas.ts`~~ — **retired.** Both
  sides build their enums, field lists and caps from `@infraweaver-io/report-contract`;
  `contracts/report-wire.json` is gone from both repos. **Applying the Cloud side FIRST
  is unchanged**: the server rejects a value its enum does not carry, and a report is a
  full snapshot, so a drift 400s every customer's run at once. Order is Cloud → package
  → engine. NOTE the engine still forks `capWire`: the package's clipped silently at 0.1.2,
  so this one keeps a `…` marker. The package carries the marker now — delete the
  fork at the next `report-contract` bump.
- `contracts/cloud-suppressions.infraweaver.yml` — committed in BOTH repos; see
  `contracts/README.md`.
- ~~`src/mcp/terraform/policyAuthor.ts` ⇄ UI `src/features/app/policy-rule-spec.ts`~~ —
  **retired.** The rule-spec semantics are `@infraweaver-io/policy-spec`; this module
  keeps only the emitters (Rego, tfpolicy HCL, plan fixture). The theme vocabulary came
  with it — `authorPolicy` advertises `CROSSWALK_THEMES`, and `crosswalk.test.ts` pins
  it against this engine's `THEME_TO_NIST` keys, which is what turns a theme into a
  control citation. `contracts/policy-rule-selftest.json` stays for the same two reasons
  as `frameworks.json`.
- `src/brand.ts` `DOC_LINKS` ⇄ UI `src/app/[locale]/(marketing)/docs/{models,
  configuration}/page.tsx` heading ids — the deep links this engine prints into
  CI logs and PR comments. Pinned from both sides by `contracts/doc-links.json`;
  the UI also keeps 308 redirects for the short URLs older releases printed, and
  that list is append-only (those URLs live on in PR comments already sent).
  The reader of one of these links is by definition already stuck, so a 404 is
  the worst possible moment to fail them.
- After editing `action.yml`: run `pnpm docs:inputs` AND `pnpm docs:ui-inputs` (the
  latter writes into the sibling UI checkout). `pnpm check:docs` gates the former.

**Before committing:** `pnpm typecheck && pnpm lint:rules && pnpm check:entrypoints && pnpm check:docs && pnpm check:readme-i18n && pnpm test:coverage && pnpm build`.
Editing `README.md` invalidates the i18n stamp — re-review `docs/i18n/README.*.md`,
then `node scripts/check-readme-i18n.ts --stamp`.

<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **infraweaver-action** (6199 symbols, 15817 relationships, 300 execution flows). Use the GitNexus MCP tools to understand code, assess impact, and navigate safely.

> Index stale? Run `node .gitnexus/run.cjs analyze` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? `npx gitnexus analyze` (npm 11 crash → `npm i -g gitnexus`; #1939).

## Always Do

- **MUST run impact analysis before editing any symbol.** Before modifying a function, class, or method, run `impact({target: "symbolName", direction: "upstream"})` and report the blast radius (direct callers, affected processes, risk level) to the user.
- **MUST run `detect_changes()` before committing** to verify your changes only affect expected symbols and execution flows. For regression review, compare against the default branch: `detect_changes({scope: "compare", base_ref: "main"})`.
- **MUST warn the user** if impact analysis returns HIGH or CRITICAL risk before proceeding with edits.
- When exploring unfamiliar code, use `query({search_query: "concept"})` to find execution flows instead of grepping. It returns process-grouped results ranked by relevance.
- When you need full context on a specific symbol — callers, callees, which execution flows it participates in — use `context({name: "symbolName"})`.
- For security review, `explain({target: "fileOrSymbol"})` lists taint findings (source→sink flows; needs `analyze --pdg`).

## Never Do

- NEVER edit a function, class, or method without first running `impact` on it.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis.
- NEVER rename symbols with find-and-replace — use `rename` which understands the call graph.
- NEVER commit changes without running `detect_changes()` to check affected scope.

## Resources

| Resource | Use for |
|----------|---------|
| `gitnexus://repo/infraweaver-action/context` | Codebase overview, check index freshness |
| `gitnexus://repo/infraweaver-action/clusters` | All functional areas |
| `gitnexus://repo/infraweaver-action/processes` | All execution flows |
| `gitnexus://repo/infraweaver-action/process/{name}` | Step-by-step execution trace |

## CLI

| Task | Read this skill file |
|------|---------------------|
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus/gitnexus-exploring/SKILL.md` |
| Blast radius / "What breaks if I change X?" | `.claude/skills/gitnexus/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?" | `.claude/skills/gitnexus/gitnexus-debugging/SKILL.md` |
| Rename / extract / split / refactor | `.claude/skills/gitnexus/gitnexus-refactoring/SKILL.md` |
| Tools, resources, schema reference | `.claude/skills/gitnexus/gitnexus-guide/SKILL.md` |
| Index, status, clean, wiki CLI commands | `.claude/skills/gitnexus/gitnexus-cli/SKILL.md` |

<!-- gitnexus:end -->
