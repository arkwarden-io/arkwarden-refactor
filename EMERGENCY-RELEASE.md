# Emergency release

How a security fix ships from this repository without waiting for the normal release cadence. Response targets and
how to report a vulnerability are in [SECURITY.md](SECURITY.md).

1. **Keep it private.** Open a draft security advisory for the report in this repository (**Security → Advisories →
   New draft security advisory**), and request a CVE from it if one applies. Prepare the fix in the advisory's
   temporary private fork. Actions don't run there, so run the tests locally.
2. **Fix PR.** When the fix is ready, open it against `main` as a `fix:` commit (never `fix!:`, which the
   title check refuses; if it changes behaviour users rely on, say in the pull request what they must change). release-please makes the next release a patch release. Every required check runs, as on any pull request; none is skipped. Merge it as soon as
   they pass, to keep the window between the public fix and the release short.
3. **Dependency cooldowns don't hold a fix back.** The cooldowns in `.github/dependabot.yml` delay only
   Dependabot's version updates. Dependabot security updates ignore them, and the fix PR can bump any
   dependency by hand.
4. **An upstream fix less than 24 hours old.** pnpm refuses to install a version younger than 24 hours
   (`minimumReleaseAge`). If the fix needs one, add that exact version (`name@x.y.z`, never a range or a bare
   name) to `minimumReleaseAgeExclude` in `pnpm-workspace.yaml`, with a comment saying why, and remove the entry
   in the next change once the version is a day old.
5. **Release.** Merge the release pull request release-please opens (`chore(main): release X.Y.Z`). `release.yml`
   then checks the tag matches `package.json`, builds and signs the SBOM, publishes `@arkwarden/refactor` to npm
   through trusted publishing with provenance (job `publish`, environment `npm`), attaches the SBOM to the
   GitHub release, and moves the `v0` and `v0.2` tags forward to the new release.
6. **Check what shipped.**
   - npm shows provenance for the new version, and `npm audit signatures` passes on an install of it.
   - `npm pack @arkwarden/refactor@X.Y.Z`, then `gh attestation verify` on that tarball with
     `--repo arkwarden-io/arkwarden-refactor`, passes.
   - `git ls-remote --tags origin v0 v0.2` shows both tags on the release commit.
7. **Publish the advisory.** Publish the draft advisory, naming the fixed version and its commit SHA. Published advisories reach
   the GitHub Advisory Database, which drives Dependabot alerts for everyone who depends on `@arkwarden/refactor`.
8. **Tell users who pin.** Workflows on `@v0` or `@v0.2` get the fix on their next run. Workflows that pin a commit SHA or an exact tag don't: the advisory gives the new release's commit SHA to move to.
