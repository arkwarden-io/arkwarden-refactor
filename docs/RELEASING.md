# Releasing arkwarden-refactor

How a release happens, which credentials it needs, and how to recover one that
went sideways. Maintainer-facing — the only doc in this folder that is; the
rest of `docs/` is user-facing.

## The pipeline (all in `.github/workflows/release.yml`)

Three gated stages on every push to `main`:

1. **release-please** — reads Conventional Commit subjects, keeps one release PR
   open (`chore(main): release X.Y.Z`, branch
   `release-please--branches--main--components--arkwarden`). Merging that PR
   cuts the tag and the GitHub Release. The commit TYPE derives the version;
   never hand-edit `version`, `CHANGELOG.md` or `.release-please-manifest.json`.
2. **verify** — asserts the tag matches `package.json`. The tests are not
   re-run here: merging the release PR is a push to `main`, so test.yml already
   runs its full gate set on the released SHA.
3. **build**, **sign**, then **publish** — `build` has read-only scopes and no secret: it installs,
   builds, generates the SBOM and packs the tarball, then hands both over as an artifact with a
   checksum passed as a job output. `sign` installs nothing: it checks that checksum and signs the
   SBOM with `ARKWARDEN_SIGNING_KEY`, using Node's own modules only. `publish` (the only job with
   the OIDC and attestation capability) runs no install and no build: it verifies the
   checksums, attests the tarball and the release assets, publishes that exact tarball
   to npm via **OIDC trusted publishing** (no npm token exists anywhere), attaches the
   SBOM to the Release and moves the `vN` / `vN.M` float tags consumers pin. A float
   tag only moves forward: it is left alone when the released tag is not the newest in
   its line.

## After a release: move the web app's Action pin

The web app (`arkwarden-cloud`) pins this Action by commit in `src/config/action.ts`
(`ACTION_REF`); every workflow the Cloud generates and every docs snippet
uses it. Once the release is tagged, with `arkwarden-cloud` checked out beside this
repo and this clone holding the new tag (`git fetch --tags`):

```sh
pnpm docs:ui-inputs
```

then commit the changed `arkwarden-cloud` files there. The command also
regenerates the inputs page, and it moves `ACTION_COMMIT` / `ACTION_VERSION` to the
commit that `v<package.json version>` points at. If the tag does not resolve
locally (shallow clone, no tags, release not tagged yet) it says so and leaves the pin
alone. `test/uiInputDocs.test.ts` fails when the pin is behind the latest tag, and
skips with a message in the same cases.

## Secrets this repo uses

| Secret | What it is | Used by | If missing/expired |
|---|---|---|---|
| `RELEASE_PLEASE_TOKEN` | The shared release-automation PAT (below) | release-please tagging, float-tag moves | Normal releases still work (falls back to `GITHUB_TOKEN`); only RETRIES and recovery dispatches 403 |
| `ARKWARDEN_SIGNING_KEY` | Ed25519 private key for SBOM signing | `Sign the SBOM` step | Release aborts (fail-closed by design — never ship an unsigned inventory) |
| `TEST_REPO_TOKEN` | Fine-grained PAT, Contents R/W on `arkwarden-io/test-repo` only | security-tests.yml fixture auth | Security-test jobs fail their preflight with a clear error |

There is deliberately **no npm token**: publishing authenticates via OIDC, and
`NODE_AUTH_TOKEN` must stay entirely unset in the publish job (an empty string
still overrides OIDC — see the SECURITY note in the workflow).

## The shared release-automation PAT

One fine-grained PAT (suggested name `arkwarden-release-automation`) backs
release recovery across BOTH repos, stored in three secret slots:

- this repo → `RELEASE_PLEASE_TOKEN`
- `arkwarden-packages` → `RELEASE_PLEASE_TOKEN`
- `arkwarden-packages` → `ACTION_REPO_DISPATCH_TOKEN`

Mint at github.com → Settings → Developer settings → Fine-grained tokens:

- **Resource owner**: `arkwarden-io`
- **Repository access**: `arkwarden-refactor` + `arkwarden-packages`
- **Permissions**: Contents R/W, Pull requests R/W, Workflows R/W, Actions R/W

**Why a PAT at all**: the workflow's own `GITHUB_TOKEN` can only create
releases / move refs that target the branch **HEAD**; targeting any older
commit needs `workflows: write`, which `GITHUB_TOKEN` cannot be granted
(github.com/orgs/community/discussions/121022). On the happy path the release
commit IS head, so everything works tokenless — but every retry after another
push lands needs the PAT. It fails soft on expiry: happy-path releases keep
working, recovery degrades back to manual `gh api` commands.

**Rotation**: mint a replacement with the same scopes → update all three
secrets → revoke the old token. Nothing caches values.

## Recovery: the `workflow_dispatch` lever

A release that tagged but did not fully publish (verify red, npm hiccup, float
tags stuck) is re-driven from the Actions tab or:

```sh
gh workflow run release.yml --repo arkwarden-io/arkwarden-refactor -f tag=vX.Y.Z
```

It runs verify + publish at that tag using the workflow from `main` (a plain
re-run would use the tagged commit's possibly-broken workflow — that
distinction has mattered). `verify` refuses anything that is not a `vX.Y.Z` tag
reachable from `main` with a GitHub Release, and `build` builds the SHA `verify`
approved (`publish` ships what it produced), so a branch or an unreleased tag cannot be published through the lever. The publish is idempotent: a version npm already has
is skipped, the SBOM re-attaches with `--clobber`, and the float tags move via
the PAT (they usually target a non-HEAD commit in recovery — see above) but only
when the tag you re-drive is the newest in its line, so recovering an older release
cannot roll `v0` / `v0.N` back.

## Consuming `@arkwarden/*` (public npm)

The packages are public on registry.npmjs.org, so `pnpm install` needs no token, no scope
mapping and no `packages: read` permission, locally or in CI.
