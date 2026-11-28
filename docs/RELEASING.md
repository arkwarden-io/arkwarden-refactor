# Releasing infraweaver-action

How a release happens, which credentials it needs, and how to recover one that
went sideways. Maintainer-facing — the only doc in this folder that is; the
rest of `docs/` is user-facing.

## The pipeline (all in `.github/workflows/release.yml`)

Three gated stages on every push to `main`:

1. **release-please** — reads Conventional Commit subjects, keeps one release PR
   open (`chore(main): release X.Y.Z`, branch
   `release-please--branches--main--components--infraweaver`). Merging that PR
   cuts the tag and the GitHub Release. The commit TYPE derives the version;
   never hand-edit `version`, `CHANGELOG.md` or `.release-please-manifest.json`.
2. **verify** — asserts the tag matches `package.json`. The tests are not
   re-run here: merging the release PR is a push to `main`, so test.yml already
   runs its full gate set on the released SHA.
3. **publish** — build, SBOM (signed), npm publish via **OIDC trusted
   publishing** (no npm token exists anywhere), attach SBOM to the Release,
   move the `vN` / `vN.M` float tags consumers pin.

## After a release: move the web app's Action pin

The web app (`infraweaver-ui`) pins this Action by commit in `src/config/action.ts`
(`ACTION_REF`); every workflow the Cloud generates and every docs snippet
uses it. Once the release is tagged, with `infraweaver-ui` checked out beside this
repo and this clone holding the new tag (`git fetch --tags`):

```sh
pnpm docs:ui-inputs
```

then commit the changed `infraweaver-ui` files there. The command also
regenerates the inputs page, and it moves `ACTION_COMMIT` / `ACTION_VERSION` to the
commit that `v<package.json version>` points at. If the tag does not resolve
locally (shallow clone, no tags, release not tagged yet) it says so and leaves the pin
alone. `test/uiInputDocs.test.ts` fails when the pin is behind the latest tag, and
skips with a message in the same cases.

## Secrets this repo uses

| Secret | What it is | Used by | If missing/expired |
|---|---|---|---|
| `RELEASE_PLEASE_TOKEN` | The shared release-automation PAT (below) | release-please tagging, float-tag moves | Normal releases still work (falls back to `GITHUB_TOKEN`); only RETRIES and recovery dispatches 403 |
| `INFRAWEAVER_SIGNING_KEY` | Ed25519 private key for SBOM signing | `Sign the SBOM` step | Release aborts (fail-closed by design — never ship an unsigned inventory) |
| `TEST_REPO_TOKEN` | Fine-grained PAT, Contents R/W on `infraweaver-io/test-repo` only | security-tests.yml fixture auth | Security-test jobs fail their preflight with a clear error |

There is deliberately **no npm token**: publishing authenticates via OIDC, and
`NODE_AUTH_TOKEN` must stay entirely unset in the publish job (an empty string
still overrides OIDC — see the SECURITY note in the workflow).

## The shared release-automation PAT

One fine-grained PAT (suggested name `infraweaver-release-automation`) backs
release recovery across BOTH repos, stored in three secret slots:

- this repo → `RELEASE_PLEASE_TOKEN`
- `infraweaver-packages` → `RELEASE_PLEASE_TOKEN`
- `infraweaver-packages` → `ACTION_REPO_DISPATCH_TOKEN`

Mint at github.com → Settings → Developer settings → Fine-grained tokens:

- **Resource owner**: `infraweaver-io`
- **Repository access**: `infraweaver-action` + `infraweaver-packages`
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
gh workflow run release.yml --repo infraweaver-io/infraweaver-action -f tag=vX.Y.Z
```

It runs verify + publish at that tag using the workflow from `main` (a plain
re-run would use the tagged commit's possibly-broken workflow — that
distinction has mattered). The publish is idempotent: a version npm already has
is skipped, the SBOM re-attaches with `--clobber`, and the float tags move via
the PAT (they usually target a non-HEAD commit in recovery — see above).

## Consuming `@infraweaver-io/*` (GitHub Packages, restricted)

- **CI**: each workflow's own `GITHUB_TOKEN` with `packages: read` + setup-node
  `registry-url`/`scope`; every package grants this repo Read under its
  "Manage Actions access". The release workflow is the exception — it appends a
  `GH_PACKAGES_TOKEN` credential line instead, because `NODE_AUTH_TOKEN` must
  stay unset (see the workflow comments, including why the leading newline in
  that append is load-bearing).
- **Local dev**: a **classic** PAT with only `read:packages` in `~/.npmrc`
  (GitHub Packages' npm endpoint does not accept fine-grained PATs):

  ```ini
  @infraweaver-io:registry=https://npm.pkg.github.com
  //npm.pkg.github.com/:_authToken=<classic PAT>
  ```

The repo `.npmrc` carries only the scope→registry mapping — no credentials are
ever committed.
