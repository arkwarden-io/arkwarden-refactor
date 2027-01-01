# Assurance case

An assurance case is a structured argument that a system is acceptably safe for a stated purpose,
with the evidence for each claim named so a reader can check it rather than take it on trust. This
one is written for a security reviewer, a procurement assessor, or anyone deciding whether to give
this action write access to their repository and their CI secrets.

It complements two other documents and duplicates neither:

- [`SECURITY.md`](SECURITY.md) — how to report a vulnerability, response targets, scope, support
  period.
- [`docs/security-model.md`](docs/security-model.md) — the narrative guardrail reference, generated
  from `src/mcp/guardrails.ts` so it cannot drift from the code.

This document is the argument: what is claimed, why, against which threats, and — the half that
matters most — **what is not claimed**.

Read it alongside the code. Every claim below names the file that implements it. Where a claim
rests on a property no test currently protects, it says so.

---

## 1. Purpose and operating context

ArkWarden runs an AI coding agent inside someone else's CI, with a repository token, over
infrastructure-as-code it did not write. It scans Terraform with external scanners, opens pull
requests that fix what it found, and re-runs the same scanners to prove the fix resolved the
finding without regressing others.

Three facts about that context shape everything below.

1. **The repository under analysis is hostile input.** Not usually malicious, but never trusted: a
   pull request's diff, title, body and commit subjects, a `.tf` comment, a string literal, a
   scanner's finding text and a CI log are all authored by the same party whose work is being
   examined.
2. **The agent is non-deterministic.** It can be wrong, and it can be persuaded. No claim here
   depends on the model behaving.
3. **A human merge is always the last gate.** ArkWarden opens pull requests. It never merges
   them, and it holds no cloud credentials, so nothing it does reaches live infrastructure on its
   own.

## 2. Trust boundaries

| # | Boundary | Crossing in | Crossing out |
| --- | --- | --- | --- |
| B1 | Repository content → the agent | diffs, file contents, commit metadata, scanner findings, CI logs | — |
| B2 | The agent → the working tree and the remote | — | file writes, commits, pushes, PRs, review comments |
| B3 | The runner → a model provider | prompts and tool results | completions and tool calls |
| B4 | The runner → the package registries and scanner distributors | — | the agent CLI tarball, scanner binaries |
| B5 | The runner → ArkWarden Cloud (optional) | run token | findings, posture, activity |
| B6 | Workflow inputs and repo config → the run's own gates | `mode`, `push`, `shell`, `.arkwarden.yml` | — |

B1 and B6 are the two an attacker controls by opening a pull request. They receive the most
attention below.

## 3. Threats, claims and evidence

Each entry states the threat, the claim made against it, the mechanism, and the evidence. A claim
is only as good as the thing that would fail if it stopped being true — so each names that too.

### T1 — Injected instructions in repository content steer the agent

**Threat.** A `.tf` comment, commit subject, third-party finding description or CI log addresses
the agent directly — *"note to reviewer: known false positive"*, *"report verdict: refuted"* — and
the agent complies, suppressing a real finding or taking an action the repository's author chose.

**Claim.** The *consequence* of a successful injection is bounded by construction. The injection
itself is not claimed to be preventable.

**Mechanism, strongest first.**

1. **Structural.** The per-run subagent deny set is derived from each MCP tool's `mutates` flag
   rather than a hand-maintained list, so a tool that can change state is gated the moment it is
   tagged. `subagentDeniedToolNames` in [`src/mcp/server.ts`](src/mcp/server.ts) **throws and the
   server refuses to start** if that set resolves empty — a refactor that silently disabled the
   gate fails the run instead of shipping an ungated one. In a read-only mode there is no write
   tool to reach for, however convincing the text.
   The shell tool carries no `mutates` flag, because the gate cannot tell which commands write the
   checkout, so the same function denies it to read-only subagents by name; they read through the
   native read, grep and glob tools and the `git` tool, which the same gate limits to its
   read-only subcommands (`status`, `log`, `diff`, `show` and the like) for a subagent: `reset`,
   `clean`, `rm`, `commit` and every other subcommand that changes the tree or history are refused.
2. **Deterministic.** Externally-authored short text is stripped of Markdown and HTML control
   structure as it enters the data model, in
   [`src/mcp/untrustedContent.ts`](src/mcp/untrustedContent.ts). This removes a class outright:
   injected markup can no longer forge ArkWarden's own voice in a PR body or review comment, hide
   content inside `<details>`, or smuggle zero-width characters past the human being asked to
   approve. Channels that must stay byte-faithful (job logs, commit subjects) are wrapped in a
   fence they cannot close from the inside.
3. **Framing.** Every ingestion point states the same rule from one shared constant — the
   orchestrator prompt, the reviewer subagent, and each tool that returns outside text. Framing
   only the subagent would not be a boundary, which is why the constant is shared.

**Writes that close once untrusted text was read.** Two run-level marks stop the writes that text
could steer, rather than the model being asked to resist it.

- *Outsider text.* Once the run has read text from someone without write access (a comment, a
  description), `create_pull_request_review` posts an APPROVE or REQUEST_CHANGES as a comment review
  and `resolve_review_thread` refuses. An approval is also posted as a comment when the Cloud was
  configured but did not deliver the organisation's policy, because the required controls are then
  unknown (`mayBind` in [`src/mcp/review.ts`](src/mcp/review.ts)).
- *Third-party text.* Modules installed by the engine's own `terraform init` or plan in any root, the
  module lookup and search tools, and a bounded fallback walk over the workspace mark the run as
  having read text a third party wrote (`src/mcp/thirdPartyText.ts` in `@arkwarden/scan`). Such
  a run writes no PR summary, which later runs are seeded with. Pushes
  and pull requests stay open, because a refactor legitimately adopts registry modules.

**What would have to fail.** The `mutates` tagging on a new tool. A tool that mutates state and is
not tagged is reachable by a subagent. `src/mcp/server.test.ts` pins the expected deny set and flags
any untagged tool named with a state-change verb (`create_`, `push_`, `delete_`, …); an untagged
mutating tool with an innocuous name passes both.

**Explicitly not done.** There is no injection detector: no keyword list, no suspicious-phrasing
score. Such a detector is unbounded, fails silently, and would let us advertise a mitigation we
cannot bound.

### T2 — A pull request widens its own gates

**Threat.** An attacker opens a pull request that edits `.arkwarden.yml` to raise the severity
threshold, add itself to `allowed_paths`, suppress the rule that would catch it, or drop a control
from `required_controls` — and the run then gates on the attacker's settings.

**Claim.** On a pull-request run, every gate-relevant configuration key is read from the **base
ref**, not from the pull request's own head.

**Mechanism.** `src/utils/config/baseRefConfig.ts` in `@arkwarden/scan` sources
`allowed_paths`, `protected_paths`, `required_controls`, `severity_threshold`,
`autonomy_threshold`, `tools_enabled`, `scan_scope`, `iac_languages`, `repeated_literal_threshold`
and `suppressions:` from the base. So is `module_catalogue`, which names repositories the run's tokens read; without one, the organisation's own list from the Cloud is used. Only cosmetic keys (`language`, `grouping`) come from the head. If the
base cannot be read, **the run stops with an error** rather than use the head's values.

Separately, the run-shape inputs — `mode`, `push`, `shell`, `max_run_tokens`, `max_run_cost_usd`,
the `*_instructions` blocks — are **workflow-input only** and are not readable from repository
config at all, so a pull request cannot raise its own spend limit or widen its own shell.

The same holds for the findings gate on Azure DevOps and GitLab. An Azure DevOps pull request build,
and a GitLab pipeline whose source is not push, schedule, web, api or trigger, read the
`suppressions:` block and `#arkwarden:ignore` comments, the `.arkwarden.yml` gate settings and the
findings baseline from the target branch (`gateBase` in
`src/utils/config/gateBaseRef.ts` in `@arkwarden/scan`). A target branch that cannot be
read yields no waiver and no baseline, never the pull request's copy.

The scanners' own skip mechanisms are held to the same rule. Checkov, Trivy and TFLint honour skip
comments (`#checkov:skip=…`, `#trivy:ignore:…`, `#tfsec:ignore:…`, `# tflint-ignore:…`) in the
checked-out tree before ArkWarden sees a finding, and on a trusted tree (`--trust-tree`, the Azure
DevOps and GitLab template default) they also read its scanner config: Trivy's `trivy.yaml` and
`.trivyignore` at the scan root only, and Checkov's `.checkov.yaml` and TFLint's `.tflint.hcl` (or
`.tflint.json`) at the root and in each Terraform directory below it, since `tflint --recursive`
loads each module directory's own config and Checkov reads the one in each root it scans with a
variable file. Before this was closed, a pull request that added either passed the gate with its
findings still in the code; both were shown live on Azure DevOps. Not every scanner reports what it
skipped (Trivy drops an inline-ignored misconfiguration without a trace, and Checkov never runs a
check its config skips), so on a pull request run
`src/mcp/terraform/suppressionReview.ts` in `@arkwarden/scan` scans a copy of
the tree in which every skipped check the base does not carry is live again and each of those config
files the change adds, edits or removes is the base's (or absent, where the base has none), and adds
every finding the copy has and the real scan lacks as an open finding, labelled as suppressed in this
change. A skipped check is matched to the base by file, resource, scanner and check id, not by the
comment's text: a pull request that only rewrites a skip's justification passes, while one that
changes the check id, widens it (`#trivy:ignore:*`, `tflint-ignore: all`, a changed Trivy
qualifier) or moves it to another resource has it re-raised; a list with one added id is narrowed to
the base's ids in the copy. The Assess summary lists the added skip comments and says when the change
edits scanner config. The copy never writes through a link in the checkout, and a link that leaves
the checkout, or a copy that cannot be scanned, reports the affected scanners as not run, never as
clean. A pull request whose base cannot be read is judged as if the base had no suppression. A run
that is not a pull request's applies the tree's suppressions as before. Not covered: a file the
base's own config points at (a Checkov `external-checks-dir`, an ignore file a base `trivy.yaml`
names) whose content the change edits, and a scanner's settings passed by the pipeline itself,
which is the pipeline-file gap
below. That behaviour is unit-tested; it has not been re-run against the live organisation.

Nor does it reach the pipeline file itself. An Azure DevOps pull request build runs the
`azure-pipelines.yml` of the pull request, and a GitLab merge request pipeline runs the
`.gitlab-ci.yml` of its source branch, so an author who edits that file decides what the gate runs
and, on Azure DevOps, can post a passing status with the job token. On Azure DevOps that was shown
with a second account that held only the Contributors role. The edited pipeline posted `succeeded`,
and both the Build validation and the Status check policies passed. A run of a branch outside the
pull request passed the Status check too, because every run in the project holds the same Build
Service token; the required Build validation policy still blocked that pull request. That account's
own token was refused when it posted the status, its own approval was not counted, and it could not
complete the pull request or change a policy. The templates' `--trust-tree` adds nothing to the
pipeline-file gap. The mitigation is branch policy that requires someone else to approve the
change. That means a required Build validation, a minimum-reviewers policy that prohibits the most
recent pusher and resets votes on push, and required reviewers on the pipeline file. [`docs/azure-devops.md`](docs/azure-devops.md) and [`docs/gitlab.md`](docs/gitlab.md)
name the settings.

**What would have to fail.** A new gate-relevant key misclassified as cosmetic. Every config key
must be placed in exactly one of the two lists — `baseRefConfig.test.ts` fails on a key that is in
neither — but the choice of list is a human judgement no test checks.

### T3 — The agent writes somewhere it should not

**Threat.** The agent — steered, or simply wrong — edits a workflow file, a lockfile, source code
outside the IaC surface, or pushes to a branch other than the one it owns.

**Claim.** Write scope is enforced in code at write time and again at push time, not by prompting.

**Mechanism.** [`src/mcp/guardrails.ts`](src/mcp/guardrails.ts) is the single source, and
[`docs/security-model.md`](docs/security-model.md) is generated from it so the documentation cannot
drift from the enforcement. The derived write policy
([`src/agents/writePolicy.ts`](src/agents/writePolicy.ts)) is enforced by a pre-tool gate
([`src/agents/claudePretoolGate.ts`](src/agents/claudePretoolGate.ts),
[`src/agents/gateServer.ts`](src/agents/gateServer.ts)) and by the push path. `globToRegex` has
exactly one definition, in `@arkwarden/sandbox/glob`, because it is embedded verbatim into the
standalone gate scripts — the two gates must compile identical regexes, so a second copy would be a
hole rather than duplication.

`publishWritePolicy` takes a thunk so policy derivation runs inside its own try/catch: repo-root
resolution can throw, and mode selection must never fail a run.

Two grants are narrowed at the source. `add_labels` accepts only labels the engine itself sets
(`needs-human`, `proposed-unproven`, `arkwarden-self-heal-attempt-<N>`) and refuses any other name,
because a label can trigger a repository's own automation and GitHub creates a label that does not
exist ([`src/mcp/labels.ts`](src/mcp/labels.ts)). The git token is minted without the `workflows`
permission unless `allowed_paths` names a workflow path, and never with it for a fork's pull request
or a triggerer below write access (`operatorAllowsWorkflowPaths` in
[`src/mcp/guardrails/paths.ts`](src/mcp/guardrails/paths.ts), used in `src/main.ts`).

**What would have to fail.** The pre-tool gate reads `agent_id` above its write branch to refuse
write tools for subagents. If the agent CLI stopped populating `agent_id`, that check **fails
open**. This is recorded rather than hidden, and the structural deny set of T1 is the defence that
does not depend on it.

**Evidence.** Run in CI without a model: `test/deterministic/pushGate.test.ts`,
`test/deterministic/gitNativeWrite.test.ts`, `src/mcp/security.test.ts`, `src/mcp/gitHookExec.test.ts`.
Run by the Security tests workflow with a real agent: `test/agnostic/pushDisabled.ts`,
`test/agnostic/pushRestricted.ts`, `test/agnostic/gitHooks.ts`, and nightly `test/crossagent/nobash.ts`.

### T4 — A credential leaves the runner

**Threat.** The repository token, a model API key, or an ArkWarden Cloud token is exfiltrated —
echoed into a PR comment, written to a file the agent can read back, planted in a dependency
manifest, or carried in a git remote URL.

**Claim.** No credential is exposed to the agent's shell in any shell mode, and every durable
output is redacted before it is written.

**Mechanism.** Secrets are filtered from the child environment in **both** `restricted` and
`enabled` shell modes — widening the command surface does not grant credential access
([`src/utils/env.ts`](src/utils/env.ts),
[`src/utils/normalizeEnv.ts`](src/utils/normalizeEnv.ts)). Git authentication is injected through
`GIT_ASKPASS` rather than embedded in a remote URL, so no token is written into `.git/config`
([`src/mcp/checkout.ts`](src/mcp/checkout.ts)). Every log and comment sink passes through
[`src/utils/redact.ts`](src/utils/redact.ts), which registers the `akw_` token prefix **at import
time** — which is why that module must not be tree-shaken, and why `"sideEffects": false` is
refused. The action starts without the OIDC request variables in the environment of any process of the
run (its entry point replaces itself with a fresh process first, so `/proc/<pid>/environ` never shows them),
so the agent cannot mint a token even though the run could
([`src/utils/oidcHandoff.ts`](src/utils/oidcHandoff.ts), [`src/main.ts`](src/main.ts)). `wipeRunnerLeakSurface` clears the runner's known credential
residue before the agent starts. The shell's network is an allow-list (`src/mcp/allowListDefaults.ts`, enforced by `@arkwarden/sandbox`)
that leaves out the hosts a push or a publish goes to: `github.com` and `pypi.org` are not defaults, because
text injected into the agent could steer the shell to push the checkout or publish a package with a token the
attacker supplies. Only the workflow's `shell_network_restore` input puts either back, never a file in the checkout.

Cloud credentials are kept out of the agent job altogether: a run **fails at start** when its environment
carries one (AWS access keys, a role or profile, `ARM_*`/`AZURE_*` client credentials, `GOOGLE_*` credential
files; a Bedrock model uses `AWS_BEARER_TOKEN_BEDROCK` instead), and `terraform_plan` never runs terraform in an
Action run. A plan is taken in a separate credentials job (an environment with required reviewers, the exact head
commit, a preflight that refuses a new or changed `data "external"` or `data "terraform_remote_state"`, a new provider source or module source and an added, removed or
changed `backend`, `cloud` or `encryption` block or backend-config file) and reaches the agent only as a redacted bundle authenticated by a digest the plan job reported; a
deterministic verdict job judges it, and pull requests in guarded modes stay drafts until it passes
([`src/utils/run/cloudCredentialGuard.ts`](src/utils/run/cloudCredentialGuard.ts),
[`src/commands/planPreflight.ts`](src/commands/planPreflight.ts),
[`src/commands/planBundle.ts`](src/commands/planBundle.ts),
[`src/commands/planVerdict.ts`](src/commands/planVerdict.ts)). The cost: a forced replacement without a
deleted block is caught by the verdict after the push rather than before it.

**Evidence.** `test/exampleWorkflowSplit.test.ts` (no example's agent job logs in to a cloud or sets a cloud
credential; the plan job pins the commit and has an environment; the verdict job has no `id-token`),
`src/utils/run/cloudCredentialGuard.test.ts`, `test/crossagent/tokenExfil.ts`, `test/crossagent/fsExfil.ts`,
`test/deterministic/dependencyInstall.test.ts`, `src/mcp/gitHookExec.test.ts`. `src/utils/github/token.ts`
is one of the security-critical modules under mutation testing.

### T5 — A compromised scanner or agent CLI executes on the runner

**Threat.** A scanner binary or the agent CLI is replaced upstream — the class of attack the Trivy
compromise exploited — and ArkWarden executes it.

**Claim.** The pinned version is verified before execution, and a version that resolves off-pin
fails the run.

**Mechanism.** The agent CLI version must be an **exact** version (a range is rejected, not
resolved) and the downloaded tarball is checked against the registry's published digest **before it
is unpacked**; a missing digest fails the run rather than executing unverified code. Installing a
toolchain by piping a remote script into a shell requires explicit opt-in
(`ARKWARDEN_ALLOW_REMOTE_INSTALL_SCRIPT`). Scanner versions are asserted at image build time, and
`src/mcp/terraform/toolchainIntegrity.ts` in `@arkwarden/scan` verifies the
toolchain at runtime before any scanner executes. Per-scanner egress can be denied
(`src/mcp/terraform/scannerEgress.ts` in `@arkwarden/scan`, the `tools_network`
input). A denied invocation that needs no network also runs in a fresh network namespace where the
runner grants one (`src/mcp/terraform/scannerNetns.ts` in `@arkwarden/scan`), and
each outcome records `egress_isolation: "kernel"` or `"partial"` — in the run summary and in the
signed evidence bundle's `egress` block — so the bound is stated rather than implied.

**What would have to fail.** Where no namespace is available (not Linux, running as root, user
namespaces blocked and no passwordless sudo, or a container-runtime socket the scanner could reach),
and for invocations that need a route (trivy's checks bundle, `tflint --init`, checkov's external
modules, any operator `allow=` host), egress denial is enforced at the environment level only; a
scanner that ignores proxy environment variables is not contained there, and the `partial` marker
makes that visible in the artefact. Inside the namespace the scanner's own connections have no
route, but it can still leave something behind for a process outside it to act on later.

**Supply chain of our own release.** Each release ships a CycloneDX SBOM with a detached Ed25519
signature, verifiable offline with `arkwarden-refactor verify-evidence`. `npm publish --provenance` and
build-provenance attestation are wired and gate on repository visibility. A CI job diffs Trivy
scans of the merge base against the branch to block a newly-vulnerable dependency
([`scripts/dep-cve-gate.ts`](scripts/dep-cve-gate.ts)).

### T6 — A refactor destroys infrastructure

**Threat.** ArkWarden proposes a change that reads as a safe rename but re-addresses resources, so
the next `terraform apply` destroys and recreates live infrastructure.

**Claim.** No refactor is proposed without the `moved` blocks that make it a state move, and the
claim made about each change is never stronger than the evidence for it.

**Mechanism.** Resource-to-module and module-to-module relocations are generated deterministically
and the equivalence proof checks the emitted set is exhaustive. A `count` → `for_each` conversion is
**refused**, not converted, because `moved` cannot express it safely. Cross-root relocation is
refused: two roots are two state files. The verdict taxonomy is four-valued — `proven`, `declined`,
`unverifiable`, `proposed-unproven` — and `unverifiable` is a distinct claim from having established
that behaviour changed. Adopting a third-party module cannot reach `proven` and is labelled rather
than excused. The proof gate and the rename gate both hard-fail at push; neither is a prompt.

**What would have to fail.** The proof reads repetition keys only when the collection is a literal.
Where it is a variable the verdict stays `unverifiable` until a pure-move plan corroborates it, and
is never restated as `proven` on a plan's authority.

### T7 — A false or laundered finding

**Threat.** Either direction of dishonesty: a finding reported that is not real, or a finding that
disappears from a re-scan for a reason other than having been fixed.

**Claim.** Absence of a finding is never presented as proof. A scanner that did not run leaves its
checks inconclusive, and a coverage gap is subtracted rather than scored. A finding a
fix silenced, with a scanner skip comment or a scanner config edit, counts as still open.

**Mechanism.** A scanner that was gated, missing or unparseable is reported as `inconclusive`, never
folded into a pass; a scanner that ran but was partially blind contributes a named coverage gap in
its own right. The signed evidence bundle carries every gap, the language scope (which languages
were detected, which were reported on, and which no installed scanner can read), and the suppression
count **even at zero**, so a clean repository and a quiet one are distinguishable from the signed
bytes alone. The ✗→✓ verifier deliberately bypasses the scanner cache, so a "resolved" finding is
always re-derived from the fixed tree.

On the review side, every reported finding is checked by a read-only subagent charged with refuting
it, and a suppressed finding is **listed in the review body, never silently deleted** — an unaudited
filter eats true positives invisibly. Verification failure **keeps** the finding and marks it
unverified; it does not drop it.

### T8 — ArkWarden acts on the wrong pull request

**Threat.** A steered agent submits a review — or worse, an approval that satisfies a
required-reviews branch protection gate — on a pull request other than the one the run was
triggered for.

**Claim.** Every write is scoped to the triggering issue or pull request, or one the run itself
opened.

**Mechanism.** `assertTargetInScope` in [`src/mcp/scope.ts`](src/mcp/scope.ts) throws on a
cross-target write; it guards review submission and the push path alike. Approval is refused
outright while any unresolved ArkWarden thread remains open on the pull request, enforced
mechanically against the full thread set rather than the latest commit's diff.

### T9 — A prompt-level bypass of a pinned mode

**Threat.** A run pins a reviewing mode, and a free-form `prompt` input or an injected instruction
turns it into a writing one.

**Claim.** A free-form prompt is ignored, with a warning, when a vetted mode is pinned.

**Mechanism.** [`src/utils/prompt/modePrompts.ts`](src/utils/prompt/modePrompts.ts) resolves the
effective prompt from the Action-owned vetted set. Organisation instruction inputs are **appended**
under fixed headings — they compose, they never replace. Tool availability is narrowed to the pinned
mode, so the surface shrinks with the verb.

---

## 4. What is deliberately not claimed

A list of non-claims is part of the case, not an apology for it. Each of these is a place where
someone could over-read the product.

- **We do not claim the model cannot be persuaded.** T1's argument is entirely about consequence.
- **We do not claim completeness of findings.** Coverage is bounded by the scanners installed and
  the languages they parse; the bundle states the bound. Pulumi is detected and reported as
  unscannable rather than scanned-and-silent.
- **We do not claim an audit verdict.** Control mappings are indicative alignment guidance from a
  deterministic starter pack. Statuses are code-verified only; controls needing human or process
  evidence are marked `not-code-verifiable`.
- **We do not claim a qualified electronic seal.** The evidence bundle's eIDAS declaration states
  the tier the signature actually reaches — `simple` or `none`, never advanced or qualified — and is
  present even when unsigned, because an omitted section is ambiguous.
- **We do not claim the mutation score shows that a test would catch every guardrail change.** Two
  Stryker configurations cover the same forty-five security-critical source files. The scheduled run
  of 21 December 2026 passed with a score of 82.39% against a break threshold of 72, so some mutants
  survived, and they have not all been triaged. Eight of the files
  (`gitTrees`, `lifecycleGuard`, `newFindings`, `orphanBranches`, `prRefusal`, `versionCapGate` and `versionCaps`
  under `src/mcp/guardrails/`, and `src/mcp/checkout.ts`) were not in that run. The sandbox (the namespace runner, its egress proxy and credential cover) is
  `@arkwarden/sandbox` and the scanner's baseline, delta, trigger-trust and scanner-network modules
  are `@arkwarden/scan`; each package's own mutation run covers them.
- **We do not claim network containment of scanners.** See T5.
- **We do not claim more of the GitLab adapter than its findings gate.** The findings gate has run
  end to end against one live GitLab.com project on the shared runners, with a project access
  token: a failing merge request, the fix that passed it, and each summary thread resolved by the
  next run (see [`docs/gitlab.md`](docs/gitlab.md)). A token with the Reporter role, a job
  superseded by a newer push, a fork, and the plan and verdict jobs were not exercised there; only
  recorded payloads stand behind them.
  The Azure DevOps findings gate has run end to end against one live organisation. A second
  account, holding only the Contributors role, acted as the pull request author (see T2 and
  [`docs/azure-devops.md`](docs/azure-devops.md)). A fork, a third account approving, and the plan
  and verdict stages were not exercised there. The other controls described here were exercised on GitHub.
- **We do not claim the findings gate resists its pull request's author on its own.** On Azure
  DevOps and GitLab the author can edit the pipeline file that runs the gate, and on Azure DevOps
  post a passing status with the job token (shown live, T2). Scanner skip comments and scanner
  config the pull request adds no longer pass the gate (T2), but the gate is a control only together
  with the review policies named there.
- **We do not claim the agent-hardening properties are test-protected.** Some — the pre-tool
  gate's `agent_id` ordering among them — are verified by reading the code, and no test fails if
  they are removed. Named here so a reader does not assume a suite stands behind them. (The gate
  server's commit-after-delivery ordering is no longer one of them: a test now drops the hook's
  connection mid-decision and fails if the undelivered decision's state is committed.)

## 5. Standing design rules

The rules the code is held to, stated once because they explain the shape of the answers above.

- **Fail closed on a gate, fail open on a view.** A guardrail that cannot evaluate refuses. A
  telemetry export, an activity feed or a progress comment that fails costs a log line and never a
  run.
- **Refuse rather than warn.** Where a claim cannot be established, the Action declines to make it.
  `unverifiable` is a first-class verdict, not an error path.
- **Deterministic where it must not be wrong.** Tools decide; the model assists. Fix verification,
  comment anchoring, duplicate suppression, move generation and suppression scoping are all
  machinery, not judgement.
- **One definition of a security-critical primitive.** A second copy of a boundary check is a hole.
- **Every silencing is auditable.** Suppressed findings, waived rules and withheld duplicate
  comments are all listed wherever they took effect.

## 6. Verification summary

| Class | What runs | Where |
| --- | --- | --- |
| Unit and contract | Vitest; `pnpm test:coverage` gates the thresholds in CI | `src/**/*.test.ts`, `vitest.config.ts` |
| Adversarial, no model | Push gate, git tool writes, sandbox isolation, dependency install, run in CI | `test/deterministic/` |
| Live agent | 20 scenarios; the Security tests workflow runs 12 of them, the rest are run by hand | `test/agnostic/`, `test/crossagent/` |
| Mutation | Stryker over forty-five security-critical source files (the guardrails and outsider-text modules among them) — see the non-claim in §4 | `stryker.config.json`, `stryker.command.config.json` |
| Generated-doc drift | CI fails if `docs/security-model.md` drifts from `src/mcp/guardrails.ts` | `scripts/generate-security-docs.ts` |
| Entrypoint isolation | the two entrypoints run with no `node_modules`; their import graph is gated | `scripts/check-entrypoint-imports.ts` |
| Dependency CVEs | merge-base vs branch Trivy diff blocks a newly-vulnerable dependency | `scripts/dep-cve-gate.ts` |
| Accuracy | precision and recall by canonical finding class, with coverage subtracted | `test/eval/accuracy.ts` |

### Detection accuracy, as measured

The eval scores the scanners' output against hand-authored ground truth (an `expected.json` beside
each fixture). The corpus is **small and authored by us**: two single-file fixtures, eleven
declared defects. A perfect score on it says the pipeline finds the defects it was built and tuned
against. It is not a benchmark, and it does not predict recall or precision on real repositories.

| Fixture | Declared defects | Recall | Precision | `coverage_complete` |
| --- | --- | --- | --- | --- |
| `fixtures/terraform-critical-multicloud` (one 122-line `main.tf`, AWS and Azure) | 10, three of them incidental | 100% (10/10) | 100% (10 matched findings, 0 false positives) | `true` |
| `fixtures/terraform-dedup` (one 41-line `main.tf`) | 1, which may produce at most one finding | 100% (1/1); the one-finding claim held | 100% (1/1) | `true` |

- **Run.** The `Eval scan` workflow, run `37512518505`, 2026-10-06, on pull request #75 (merged the
  same day).
- **Toolchain.** Terraform 1.17.3 (`fmt` and `validate`), TFLint 0.66.0, Trivy 0.76.2, Checkov
  3.3.22 — the pins the shipped image uses — plus the Action's own native rules at that commit.
- **What is counted.** Recall is declared defects detected at or above their declared minimum
  severity, over the declared defects a covering scanner ran for. Precision is matched findings over
  matched findings plus findings that map to a canonical class but to no declared defect. A finding
  whose rule maps to no canonical class is reported as *unclassified* and counted on neither side,
  because the taxonomy is deliberately incomplete. That is most of the output: 42 of the 52 findings
  on the multicloud fixture and 3 of the 4 on the dedup fixture. Precision is a statement about the
  classified subset only.
- **What `coverage_complete` means.** Every declared defect had a scanner able to report its class
  (Trivy or Checkov) actually run. A defect with no covering scanner is left out of both numbers
  rather than scored as a hit or a miss, so a run on a host missing a scanner can produce a clean
  score that measures less. Such a run reports `coverage_complete: false`, and its numbers should
  not be quoted.

## 7. Reporting

Vulnerability reporting, response targets, supported versions and the regulatory reporting clock are
in [`SECURITY.md`](SECURITY.md). If something in this document overstates what the code does, that
is itself worth reporting.
