# Hand-synced with the Cloud repo

Moved out of `AGENTS.md`; read it before changing any file named below.

Change one, change both:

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
- The run dimensions on `run` — `action_version`, `harness`, `model_source`, `model_provider`,
  `runner_kind`, `runner_os` — are built in `src/utils/cloud/runDimensions.ts` and stamped by
  both `buildReportBody` and `buildReviewReportBody`. The version is this package's own; the harness
  (`claude-code` or `opencode`) and the model source (`managed` for a managed proxy token, `own_key`
  for the user's own provider key, `free_fallback` when the route fell back to the free model) are
  recorded on `toolState` where the model is routed (`src/phases/resolveModelAndAuth.ts`); the
  provider is the model id's prefix; the runner comes from `RUNNER_ENVIRONMENT` and `RUNNER_OS`. A
  dimension the run does not know is left out, never sent as null or empty. The Cloud's run
  columns for them follow the package (Cloud → package → Action).
- `run.providers` — `{ source, version }` per provider the checkout uses — is read from the
  `.terraform.lock.hcl` files under the working directory by `src/utils/cloud/runProviders.ts`
  (the version `init` locked, not a `required_providers` constraint; the source as the lock file
  writes it) and checked by `sanitizeRunProviders` from `@arkwarden/report-contract/contract`,
  which caps the list. The walk skips `.terraform` and `node_modules` and follows no link; a
  missing or malformed lock file leaves the field out and never fails the run.
- `run.incomplete_sources` ⇄ UI `src/domain/report/scan-coverage.ts`: the finding `source` values
  this report did not read in full, so the Cloud keeps their stored findings instead of reading them
  as fixed (`src/mcp/terraform/incompleteSources.ts`, plus the wire cap and the cloud feed in
  `buildReportBody`). A scanner the configuration turned off is not named, nor are findings below
  `severity_threshold`. `[]` = every source read in full; left out = not known. `reviewer` is read in
  full only from an operator feed with no muted, manual or unreadable record and no alert the report
  leaves out (PASS records still close findings by their `uid`). External modules are not covered:
  checkov reads inside them only when a scan passes `download_external_modules` (the module-adoption
  step), and a default scan does not call checkov incomplete for leaving them out.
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
- The remediation PR's concern marker — `<!-- arkwarden:concerns=<id>,<id> -->`, composed by
  `src/utils/github/concernMarker.ts` and appended by `create_pull_request` and
  `update_pull_request_body` (`src/mcp/pr.ts`) ⇄ UI `recordRemediationOpen` in
  `src/features/github/webhook-store.ts`, which reads it from the `pull_request` webhook to tie
  the PR to the remediation that requested it. Its form (the `arkwarden:concerns=` key, the
  comma-separated lowercase-hex concern ids, sorted and de-duplicated) must not change unless
  the Cloud's reader changes first.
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
