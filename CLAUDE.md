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

**Hand-synced with the Cloud repo — change one, change both:**

- `src/mcp/frameworks.ts` ⇄ UI `src/features/crosswalk/pack.ts` (framework registry;
  `revision` is auditor-facing and pinned by the UI's `crosswalk-pack.test.ts`).
- `src/utils/cloudReport.ts` ⇄ UI `src/features/api/schemas.ts` (report wire contract).
- `contracts/cloud-suppressions.infraweaver.yml` — committed in BOTH repos; see
  `contracts/README.md`.
- `src/mcp/terraform/policyAuthor.ts` ⇄ UI `src/features/app/policy-rule-spec.ts` —
  the §5.2 rule-spec semantics; pinned from both sides by
  `contracts/policy-rule-selftest.json`.
- `src/brand.ts` `DOC_LINKS` ⇄ UI `src/app/[locale]/(marketing)/docs/{models,
  configuration}/page.tsx` heading ids — the deep links this engine prints into
  CI logs and PR comments. Pinned UI-side by `tests/docs-deep-links.test.ts`;
  the UI also keeps 308 redirects for the short URLs older releases printed.
- After editing `action.yml`: run `pnpm docs:inputs` AND `pnpm docs:ui-inputs` (the
  latter writes into the sibling UI checkout). `pnpm check:docs` gates the former.

**Before committing:** `pnpm typecheck && pnpm lint:rules && pnpm check:entrypoints && pnpm check:docs && pnpm check:readme-i18n && pnpm test:coverage && pnpm build`.
Editing `README.md` invalidates the i18n stamp — re-review `docs/i18n/README.*.md`,
then `node scripts/check-readme-i18n.ts --stamp`.
