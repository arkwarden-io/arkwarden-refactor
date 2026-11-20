# Contributing to Infraweaver

By participating in this project you agree to abide by the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Contributor License Agreement (required)

All contributions are accepted under the [Contributor License Agreement](CLA.md).
Infraweaver is **AGPL-3.0-or-later today, with commercial dual-licensing planned** —
that model only holds if the Project Owner can relicense every contribution, which
is exactly the right the CLA grants. A plain DCO sign-off is _not_ sufficient: it
attests you had the right to submit, but does not grant the relicensing rights the
dual-license model needs.

Signing is automated by the **CLA Assistant** workflow
([`.github/workflows/cla.yml`](.github/workflows/cla.yml)): on your first PR the
`CLA Assistant` status check asks you to sign by commenting

> I have read the CLA Document and I hereby sign the CLA

once — that covers all your future PRs, and the check can't go green (so the PR
can't merge) until you do. See [`CLA.md`](CLA.md) for the full agreement.

## Development setup

Infraweaver standardises on **Node 24** and **pnpm 11** (enforced by `engines` and
the `packageManager` pin in [`package.json`](package.json)). Use Corepack so the
right pnpm is selected automatically:

```bash
corepack enable
pnpm install --frozen-lockfile
```

## Submitting a change

1. Fork the repo and create a feature branch.
2. Make your change. Match the surrounding code — ES modules, the `#app/*` subpath
   imports, named exports, existing naming/formatting — and keep the diff minimal
   and scoped to one concern.
3. Ship new behaviour with a test. Don't weaken or delete a test to go green.
4. Run the same checks CI does:

   ```bash
   pnpm typecheck         # strict TypeScript (exactOptionalPropertyTypes is on)
   pnpm check:entrypoints # stdlib-only guard for the GHA entrypoints (see below)
   pnpm test              # vitest
   ```

5. Use a [Conventional Commits](https://www.conventionalcommits.org) prefix on your
   commits / PR title (see the table below) so the change lands in the right
   changelog section when a release is cut.
6. Open the PR and sign the CLA when prompted.

Those checks are enforced in CI on every PR — a change is mergeable when they all
pass. Two gates that aren't a command: **never commit credentials, tokens, or
customer data** (in code, tests, or fixtures), and **never weaken a guardrail to
make a feature work**.

### Pull requests from a fork

Installing the dependencies needs the restricted `@infraweaver-io/*` packages on
GitHub Packages, and a fork's workflow run has no token that can read them. So a
fork PR runs the part of the `Test` workflow that needs none of them: lint, the
line-ending, entrypoint and README checks, and the token-free tests
(`pnpm test:fork`). Typecheck, the generated-docs check, knip, the coverage suite
and the build are skipped, with a notice on the run. The full suite runs when a
maintainer re-runs from a trusted branch, so a green fork run is not yet a full
pass. Fork runs never see secrets; the workflow stays on `pull_request`, never
`pull_request_target`.

If you add a test whose import graph never reaches an `@infraweaver-io/*` package,
add it to `vitest.fork.config.ts`; `test/forkSafeSuite.test.ts` fails if a listed
suite starts depending on one.

For maintainers setting up branch protection: every workflow starts on every
pull request, so any of these jobs can be a required status check. The heavy
ones (Plan oracle, Eval scan, Security tests, Supply chain, Workflow lint) decide
in a first `changes` job whether the PR touches what they test, and skip
otherwise; a skipped job passes a required check. For the security tests,
require the **Security tests** job, not a matrix cell: a skipped matrix job
reports no per-cell check, so a required cell would stay "Expected" forever. A
workflow-level `paths:` filter has the same effect on a required check, which is
why none of these use one.

## Conventional Commits → the changelog

Releases are automated: release-please reads the Conventional Commit subjects on
`main` and opens a release PR that bumps `package.json` and `CHANGELOG.md`.
Merging that PR cuts the tag, publishes to npm and moves the `vN` / `vN.M` float
tags consumers pin to. So your prefix decides both the changelog section **and**
the version bump — the PR-title check enforces the format. Your
[Conventional Commits](https://www.conventionalcommits.org) prefix decides which
section (if any) your change appears in:

| Prefix      | Changelog section        |
| ----------- | ------------------------ |
| `feat:`     | Features                 |
| `fix:`      | Bug Fixes                |
| `perf:`     | Performance Improvements |
| `refactor:` | Code Refactoring         |
| `docs:`     | Documentation            |

Every other prefix — `build:` `ci:` `test:` `style:` `chore:` `deps:` `revert:` —
is parsed and then deliberately **dropped**, so routine maintenance doesn't churn
the release notes. An optional scope renders as a bold lead-in (`fix(mcp): …`
becomes **mcp:** …) and each entry links its short commit SHA.

The prefix **does** choose the version: `fix:` → patch, `feat:` → minor, and
`feat!:` / `BREAKING CHANGE:` → major once past 1.0. While the version is still
`0.x`, a breaking change bumps the **minor** instead (there is no major number to
spend), which is why the docs tell consumers to pin `@v0.3` rather than `@v0`.

**Don't hand-edit the version in a feature PR.** release-please owns
`package.json`'s `version`, `CHANGELOG.md` and `.release-please-manifest.json`;
editing them by hand puts the manifest and the tags out of sync.

## The stdlib-only entrypoint guard

[`src/entry.ts`](src/entry.ts) (`main`) and [`src/entryPost.ts`](src/entryPost.ts)
(`post`) run via `node <file>.ts` **before** `node_modules` exists — the main
step installs deps only after `entry.ts` boots, and the post step never gets a
`node_modules` tree. So those two files and their entire transitive import graph
may import only `node:*` builtins, relative siblings, and the `#app/*` /
`#package.json` subpath imports. `pnpm check:entrypoints` (run in CI) enforces
this — a stray `@actions/core`/third-party import there breaks every consumer's
run with `ERR_MODULE_NOT_FOUND`.

## Dependencies (Dependabot)

Dependency updates come from **Dependabot** — [`.github/dependabot.yml`](.github/dependabot.yml)
is the only config; there is no `renovate.json` in this repo. Dependabot opens PRs
on a weekly schedule (06:00 Europe/London on Monday), never automerges, and
prefixes every commit `deps:`:

- **npm** minor/patch land as one grouped PR, but the agent-loop and type-system
  packages (`@anthropic-ai/claude-code`, `opencode-ai`, `@modelcontextprotocol/sdk`,
  `typescript`, `arktype`, …) and every npm **major** each get their own PR.
- **GitHub Actions** are grouped, and Dependabot rewrites both the commit SHA and
  the trailing `# vX` comment. The dogfood workflow's own
  `infraweaver-io/infraweaver-action@main` stays unpinned on purpose — it tracks the
  default branch so a release can't skip being exercised against this repo, and it's
  first-party, not third-party supply chain. Both `.pinact.yaml` and
  `.github/zizmor.yml` carve it out. Note this is the OPPOSITE of what we tell
  consumers: they pin `@v0.3` (see the README), because they want release-gated code
  and we want the unreleased kind.
- Security advisories are raised at any time and bypass the weekly window.

**Tool pins are hand-maintained.** Renovate carried a custom regex manager that
bumped the scanner versions in the `Dockerfile` ARGs (`TF_VERSION`,
`TFLINT_VERSION`, `TRIVY_VERSION`, `CHECKOV_VERSION`) and the matching `version:`
pins in `README.md`, `docs/i18n/README.<lang>.md` and `examples/**/*.yml`.
Dependabot has no equivalent — its Docker support covers `FROM` images only, not
ARG-shaped version pins. Bump those by hand and keep the Dockerfile and the
templates in step. The Dockerfile's build-time assertion fails the image if a tool
resolves off-pin, so a stale pin fails the build rather than silently installing
floating-latest.

## Pinning GitHub Actions

Pin every third-party action to a **full commit SHA** with a trailing version
comment, never a moving tag:

```yaml
- uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
```

A SHA can't be force-moved; a tag can. Dependabot rewrites both the SHA and the
`# vX` comment on each upstream release.
