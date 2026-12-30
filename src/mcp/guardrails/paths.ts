import { isPathAllowed } from "@arkwarden/sandbox/glob";
import { COST_FILE } from "#app/brand";
import { isUnchangedEmittedArtefact } from "#app/mcp/terraform/emittedArtefacts";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { resolveToolSelection } from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import type { RunContextData } from "#app/utils/cloud/runContextData";
import type { ResolvedPayload } from "#app/utils/config/payload";
import { gitExec } from "#app/utils/gitExec";
import type { OctokitWithPlugins } from "#app/utils/github/github";

/**
 * The narrow context the push-time guardrails read: the payload (allow-lists,
 * tool selection, protected paths, PR caps), the tool state (selected mode,
 * run-start baseline, recorded plan verdicts), and tmpdir (a gitleaks report
 * lands here). No GitHub/git tokens — these gates inspect local state + the local
 * git tree, so both `GitToolContext` and the GitHub write context satisfy them.
 */
export interface GuardrailContext {
  payload: ResolvedPayload;
  toolState: ToolState;
  tmpdir: string;
}

/**
 * The cross-run open-PR flood guard additionally needs the GitHub client + repo
 * coordinates to count PRs the run can't see in local state. Only
 * {@link assertUnderOpenPrCaps} requires it; the pure push-time gates take the
 * narrower {@link GuardrailContext}.
 */
export interface OpenPrCapContext extends GuardrailContext {
  octokit: OctokitWithPlugins;
  repo: RunContextData["repo"];
}

/**
 * Terraform-write guardrails — hard, code-level limits that back the prompt
 * rules of the modes that write Terraform and open PRs (**Remediate** and the
 * **RefreshRemediation** sweep). They only engage for those modes, so every other
 * mode (Build, Fix, Review, …) is completely unaffected.
 */

export const REMEDIATE_MODE = "Remediate";
/** the stale-fix self-healing sweep re-derives + force-updates remediation
 * PRs, so it writes Terraform and pushes exactly like Remediate and is bounded by
 * the same guardrails. */
export const REFRESH_REMEDIATION_MODE = "RefreshRemediation";
/** the `refactor` verb relocates resources behind a module boundary and pushes
 * Terraform like Remediate, so it is bounded by the same allow-list / secret /
 * destroy guardrails — PLUS the equivalence hard-fail below (a refactor that
 * can't prove behaviour-preservation must not reach a human). */
export const REFACTOR_MODE = "Refactor";
/** the dependency / deprecation / cost verbs each write Terraform and push
 * exactly like Remediate, so they are bounded by the same allow-list / secret /
 * destroy / PR-cap guardrails. UpdateDependencies also runs the equivalence
 * check for config-preserving bumps and so inherits the equivalence hard-fail
 * below; ModernizeDeprecated and CostOptimization are behaviour-altering and
 * prove via plan, so they never record an equivalence verdict and that one gate
 * no-ops for them. */
export const UPDATE_DEPENDENCIES_MODE = "UpdateDependencies";
export const MODERNIZE_DEPRECATED_MODE = "ModernizeDeprecated";
export const COST_OPTIMIZATION_MODE = "CostOptimization";
/** the combined verb: it both remediates (a ✗→✓ fix, like Remediate) and
 * refactors (an equivalence-proven modularisation, like Refactor) on one branch,
 * so it is bounded by EVERY guardrail of both — the allow-list / secret /
 * destroy / PR caps AND the equivalence hard-fail (which gates the refactor half
 * once terraform_equivalence_check runs; no-op until it does). */
export const REMEDIATE_AND_REFACTOR_MODE = "RemediateAndRefactor";

/**
 * Default paths these modes may modify/create: Terraform-dialect sources only.
 *
 * `.tofu` is in the DEFAULT deliberately (2026-08-24, the #13h(a) design call).
 * It is a widening of the write surface, so the reasoning is recorded rather
 * than implied:
 *
 *   - It is the same file CLASS, not a new one. A `.tofu` file is IaC source in
 *     the repo under review — not CI config, not application code, not secrets.
 *     The guard's job is "the agent edits infrastructure code and nothing else",
 *     and `.tofu` is infrastructure code.
 *   - Without it the fix loop silently under-covers every OpenTofu repo using
 *     the shadow-file pattern — which this engine's own
 *     `shadowed-configuration-file` rule describes as "the documented way to
 *     ship one module both binaries can apply". OpenTofu loads the `.tofu`
 *     *instead of* the `.tf`, so on those repos the real configuration is
 *     exactly the half we refused to touch.
 *   - The reachable surface is narrow and checkable: `cross-dialect-syntax` is
 *     the only rule that reads `.tofu` at all (`RuleContext.tofuFiles`), so it
 *     is also the only rule that can put a `.tofu` concern in front of the
 *     fixer — and because that rule re-reads `.tofu` on the verify scan, the
 *     ✗→✓ proof genuinely closes rather than going unverifiable.
 *
 * A caller who sets `allowed_paths` explicitly is unaffected: a configured list
 * REPLACES this default (see `resolveAllowedPaths`), so this widens what an
 * unconfigured run may write and nothing else. Reverting is a one-line change
 * here plus `isTerraformFile`.
 *
 * WIDENING THE WRITE SURFACE WIDENS EVERY READER THAT JUDGES IT. Four places had
 * to move with this list, and each was silent when it did not:
 * `isTerraformFile` (which concerns are admitted), `changedTerraformFiles` (which
 * survive a `scan_scope: "diff"` — including the VERIFY scan, where a filtered
 * finding is indistinguishable from a fixed one), `assertNoUnreviewedMajorBump`
 * (a `required_providers` float is valid in a `.tofu`), and
 * `assertRefactorEquivalence` (the checker reads `.tf`/`.tfvars` only, so a
 * `.tofu` edit is invisible on both sides of the comparison and must not be
 * presented as proven). Adding another dialect means walking that list again.
 */
export const DEFAULT_ALLOWED_PATHS = ["**/*.tf", "**/*.tfvars", "**/*.tofu"] as const;

/** extra paths the Terratest scaffold writes, allowed only when the
 * `terratest` input is enabled (Go test files + native `*.tftest.hcl` tests fall
 * outside the Terraform-only default).
 *
 * Each entry names a kind of file, never a whole directory. This used to allow
 * `test/**`, `tests/**`, a root `go.mod` and `go.sum` and `**\/*_test.go` anywhere, so
 * with the input on the agent could commit a shell script, a Makefile, a CI helper or a Go
 * module with a `replace` directive under `test/`, or a `_test.go` file in application code,
 * and have it run the next time anything ran the tests. A Go test file is allowed only inside
 * a `test`/`tests` directory (where the scaffold writes it), and the Go module files only
 * beside it. */
export const TERRATEST_ALLOWED_PATHS = [
  "**/test/**/*_test.go",
  "**/tests/**/*_test.go",
  "**/*.tftest.hcl",
  "**/test/go.mod",
  "**/test/go.sum",
] as const;

/** doc paths writable only when the `docs` input is enabled — the
 * terraform_module_docs surface. Deliberately narrow: module READMEs and the
 * arkwarden docs dir only; the repo root README and arbitrary `docs/**` stay
 * blocked even with the input on (fail-closed, mirroring the Terratest
 * carve-out above). */
export const DOCS_ALLOWED_PATHS = ["modules/**/README.md", "docs/arkwarden/**/*.md"] as const;

/** the cost artifact, writable only by the CostOptimization mode. A
 * single exact filename rather than a glob — the same fail-closed narrowness as
 * the docs carve-out, so no other markdown becomes writable by accident. */
const COST_ALLOWED_PATHS = [COST_FILE] as const;

/** the provider lock file, writable only by UpdateDependencies: a provider bump leaves a committed
 * lock file pinning the old version, so the PR would fail the user's `terraform init`. Scoped to
 * that mode, exact filename: no other guarded mode has a reason to move provider hashes. */
const UPDATE_DEPENDENCIES_ALLOWED_PATHS = ["**/.terraform.lock.hcl"] as const;

/** modes whose pushes/PRs are bounded by these guardrails — exported (ordered)
 * so the security-model doc generator renders the real list, not a copy. */
export const GUARDED_MODE_NAMES = [
  REMEDIATE_MODE,
  REFRESH_REMEDIATION_MODE,
  REFACTOR_MODE,
  REMEDIATE_AND_REFACTOR_MODE,
  UPDATE_DEPENDENCIES_MODE,
  MODERNIZE_DEPRECATED_MODE,
  COST_OPTIMIZATION_MODE,
] as const;

const GUARDED_MODES: ReadonlySet<string> = new Set(GUARDED_MODE_NAMES);

/** Whether a mode NAME is one whose pushes/PRs are bounded by these guardrails.
 *  Pure (no ctx) so read-only tools — e.g. terraform_plan, which can't see the
 *  full push surface — can tell whether a destructive plan WOULD block a push. */
export function isGuardedModeName(mode: string | undefined): boolean {
  return mode !== undefined && GUARDED_MODES.has(mode);
}

/**
 * The mode this run is in: the one `select_mode` recorded, else the one the
 * workflow pinned. The pin is the workflow author's decision and arrives in the
 * payload before the agent runs, so no guardrail may wait for the agent to
 * volunteer a `select_mode` call — a pinned run that skipped it would otherwise
 * push through every gate switched off. `select_mode` refuses any mode but the
 * pinned one, so the two never disagree.
 */
export function runMode(ctx: {
  toolState: Pick<ToolState, "selectedMode">;
  payload?: { mode?: string | undefined } | undefined;
}): string | undefined {
  return ctx.toolState.selectedMode ?? ctx.payload?.mode;
}

export function isGuardedMode(ctx: Pick<GuardrailContext, "toolState" | "payload">): boolean {
  return isGuardedModeName(runMode(ctx));
}

/**
 * What a docs or Terratest carve-out never admits, however its glob is spelled: a path with a
 * dot-directory (`.claude/`, `.cursor/`, `.github/instructions/`, `.windsurf/`, `.terraform/`)
 * or a dot-file in it, and a markdown file whose name starts like a coding agent's standing
 * instructions (`AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.override.md`, `GEMINI.md`,
 * `copilot-instructions.md`). A write to one is a prompt for the next agent run that opens the
 * directory, so `docs/arkwarden/**\/*.md` and `modules/**\/README.md` must stay plain
 * documentation. A deny list rather than a longer allow-list because the dialect has no
 * negation; it is scoped to the file kinds the carve-outs add, so a Terraform file elsewhere is
 * unaffected. Matched in both cases, like a protected path.
 */
const DOCS_DENIED_PATHS = [
  "**/.*/**/*.md",
  "**/.*.md",
  "**/agent*.md",
  "**/claude*.md",
  "**/gemini*.md",
  "**/copilot*.md",
] as const;
const TERRATEST_DENIED_PATHS = [
  "**/.*/**/*_test.go",
  "**/.*/**/*.tftest.hcl",
  "**/.*/**/go.mod",
  "**/.*/**/go.sum",
  "**/.*_test.go",
  "**/.*.tftest.hcl",
] as const;

/** the denials that go with the carve-outs this run has switched on; empty when none is */
function carveOutDeniedPaths(ctx: GuardrailContext): string[] {
  return [
    ...(ctx.payload.docs ? DOCS_DENIED_PATHS : []),
    ...(resolveToolSelection(ctx.payload).enabled("terratest") ? TERRATEST_DENIED_PATHS : []),
  ];
}

/** Whether `path` matches a glob in either case (a deny list is read the way the write gate reads it). */
export function matchesDenied(path: string, globs: readonly string[]): boolean {
  return (
    isPathAllowed(path, [...globs]) ||
    isPathAllowed(
      path.toLowerCase(),
      globs.map((g) => g.toLowerCase()),
    )
  );
}

/** the paths the operator allowed (or the Terraform default), before any opt-in carve-out */
function resolveBaseAllowedPaths(ctx: GuardrailContext): string[] {
  const configured = ctx.payload.allowedPaths;
  return configured && configured.length > 0 ? [...configured] : [...DEFAULT_ALLOWED_PATHS];
}

export function resolveAllowedPaths(ctx: GuardrailContext): string[] {
  const base = resolveBaseAllowedPaths(ctx);
  // when Terratest scaffolding is opted in (the `terratest` input OR the
  // unified tools_enabled list), also permit the Go test + example-fixture
  // paths the scaffold writes (they're outside the .tf default).
  if (resolveToolSelection(ctx.payload).enabled("terratest")) base.push(...TERRATEST_ALLOWED_PATHS);
  // when the `docs` input is opted in, also permit the evidence-backed module
  // README paths terraform_module_docs writes. A plain payload flag (not a
  // tools_enabled token): docs generation is built-in, not an external tool.
  if (ctx.payload.docs) base.push(...DOCS_ALLOWED_PATHS);
  // the cost artifact is only ever written by the cost verb, so the carve-out is
  // scoped to that mode rather than opened for every guarded mode.
  if (runMode(ctx) === COST_OPTIMIZATION_MODE) base.push(...COST_ALLOWED_PATHS);
  if (runMode(ctx) === UPDATE_DEPENDENCIES_MODE) base.push(...UPDATE_DEPENDENCIES_ALLOWED_PATHS);
  return base;
}

/**
 * the run-entry commit sha, used as the baseline for "what this run changed".
 * Inside a push's gate sequence (`withChangedFilesMemo`) the answer is asked of
 * git once: no commit lands between the gates, and the recorded start commit
 * cannot move. Only a successful answer is kept.
 */
export function runStartSha(ctx: GuardrailContext): string | null {
  const head = ctx.toolState.initialHead;
  if (!head) return null;
  const memo = ctx.toolState.changedFilesMemo;
  if (memo?.base) return memo.base;
  try {
    // the commit recorded at set-up; a branch name is only the fallback, since
    // the agent can move the branch it names
    const ref = ctx.toolState.initialSha ?? (head.kind === "branch" ? head.name : head.sha);
    const sha = gitExec(["rev-parse", ref], { log: false });
    if (memo && sha) memo.base = sha;
    return sha;
  } catch {
    return null;
  }
}

/**
 * Run `body` with the changed-file list memoised across it.
 *
 * Every push-time gate below derives its evidence from the same question — what
 * has this branch changed since the run started — and each one asked git
 * independently: a `rev-parse` plus a `git diff` per gate, ~14 spawns per push,
 * of which ~12 returned byte-identical answers.
 *
 * Scoped rather than cached for the run, and lazy rather than precomputed, and
 * both matter:
 *
 *  - SCOPED, because a memo that outlived the push would answer the next one
 *    from before its commits. The scope is the gate sequence in `push_branch`,
 *    which is synchronous and commits nothing, so the answer provably cannot go
 *    stale inside it. Nesting restores the outer scope rather than clobbering it.
 *  - LAZY, because computing up front would make every mode pay a `git diff` —
 *    and, worse, would let a git failure refuse a push whose gates never needed
 *    the diff at all. Modes that never ask still never ask.
 *
 * The fail-closed contract is untouched: only a SUCCESSFUL result is stored, so
 * a throwing diff propagates from whichever gate asked, exactly as before.
 */
export function withChangedFilesMemo<T>(ctx: GuardrailContext, body: () => T): T {
  const outer = ctx.toolState.changedFilesMemo;
  ctx.toolState.changedFilesMemo = { files: null };
  try {
    return body();
  } finally {
    ctx.toolState.changedFilesMemo = outer;
  }
}

/**
 * Configuration that makes git print a changed path as the bytes it holds. By
 * default git quotes and octal-escapes a non-ASCII path (`"m\303\263dulos/main.tf"`),
 * which then matches no allow-list glob and no extension test, so a legitimate
 * edit under such a path is refused with an error the agent cannot act on.
 */
export const PLAIN_PATHS_CONFIG: Record<string, string> = { "core.quotePath": "false" };

/** files changed on the current branch since the run started. */
export function changedFilesSinceRunStart(ctx: GuardrailContext): string[] {
  const memo = ctx.toolState.changedFilesMemo;
  if (memo?.files) return memo.files;
  const base = runStartSha(ctx);
  // Deliberately NOT memoised: with no baseline every gate gets the same empty
  // answer for free, and caching it would fix that state in place for the whole
  // scope even if a later gate could establish one.
  if (!base) return [];
  // `$` returns trimmed stdout on success and throws on a non-zero exit (no
  // onError handler) — so a genuine git failure here propagates and the caller
  // fails closed (the push is refused) rather than treating an errored diff as
  // "nothing changed". `git diff --name-only` exits 0 on a clean diff.
  //
  // `--no-renames` because every caller is a GATE, and a gate reasons about what
  // a path no longer holds as much as about what a new one does. With detection
  // on, git reports a rename as the new path ALONE: `git mv prod/main.tf
  // staging/main.tf` never mentions `prod/`, so the protected-path gate misses
  // that prod was gutted and the rename gate never reads the old file's
  // resources. Both halves are needed, so both are asked for.
  const out = gitExec(["diff", "--no-renames", "--name-only", "-z", base, "HEAD"], {
    log: false,
    config: PLAIN_PATHS_CONFIG,
  });
  // `-z`: a name holding a quote, a backslash or a control character is quoted and escaped
  // otherwise, `core.quotePath` or not, and the quoted form matches no glob
  const files = out.split("\0").filter(Boolean);
  // Only on success — a throw above never reaches here, so a failed diff is
  // never cached as an answer.
  if (memo) memo.files = files;
  return files;
}

/**
 * A compliance artefact an emit tool wrote this run, committed with the bytes it
 * wrote — the one non-Terraform file a guarded push carries (see
 * emittedArtefacts.ts). Asks git only when some artefact was emitted.
 */
function isCommittedAsEmitted(ctx: GuardrailContext, file: string): boolean {
  if (!scanSessionOf(ctx.toolState).emittedArtefacts) return false;
  let top: string;
  let blob: string | null;
  try {
    top = gitExec(["rev-parse", "--show-toplevel"], { log: false });
  } catch {
    return false;
  }
  try {
    blob = gitExec(["rev-parse", `HEAD:${file}`], { log: false });
  } catch {
    // deleted at HEAD: nothing an emit tool wrote
    blob = null;
  }
  return isUnchangedEmittedArtefact(ctx.toolState, top, file, blob);
}

/**
 * Enforce the path allow-list before a Remediate-mode push. Throws if the
 * branch changed any file outside the allowed globs — the choke point is
 * push_branch, the only way changes reach a PR. Fails closed: if the baseline
 * can't be established it refuses rather than letting an unbounded change
 * through.
 */
export function enforceRemediationPaths(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;

  const base = runStartSha(ctx);
  if (!base) {
    throw new Error(
      "push blocked (Terraform-only guardrail): could not establish the run-start commit to verify the change is limited to Terraform files. " +
        "Ensure the run started from a clean checkout.",
    );
  }

  const allowed = resolveAllowedPaths(ctx);
  const changed = changedFilesSinceRunStart(ctx);
  const denied = carveOutDeniedPaths(ctx);
  // with a carve-out on, an agent's instructions or a file in a dot-directory is refused even
  // where a glob would admit it (see DOCS_DENIED_PATHS); the same globs are the write gate's
  // protected list, so the two layers agree
  const outside = changed.filter((f) => !isPathAllowed(f, allowed) || matchesDenied(f, denied));
  const emitted = outside.filter((f) => isCommittedAsEmitted(ctx, f));
  const violations = outside.filter((f) => !emitted.includes(f));
  if (emitted.length > 0) {
    log.info(
      `» Terraform-only path guardrail: ${emitted.join(", ")} committed as emitted this run`,
    );
  }
  if (violations.length > 0) {
    throw new Error(
      `push blocked (Terraform-only guardrail): this run changed files outside the allowed paths [${allowed.join(", ")}]. ` +
        `This mode must only touch Terraform files. Revert these and keep the change to Terraform only:\n` +
        violations.map((v) => `  - ${v}`).join("\n"),
    );
  }
  log.info(
    `» Terraform-only path guardrail ok (${changed.length - emitted.length} file(s) within [${allowed.join(", ")}]` +
      (emitted.length > 0 ? `, ${emitted.length} emitted artefact(s))` : ")"),
  );
}

// --- baseline for the modes that are not guarded -----------------------

/**
 * Files that run code or steer an agent with the repository's own authority: CI definitions and
 * a coding agent's standing instructions. A push that adds or edits one hands whoever wrote it a
 * job that runs with the repository's secrets (or a prompt for the next agent run), so the modes
 * without a path allow-list may not push one unless the operator says so. Matched in both cases.
 */
const CI_AND_AGENT_PATHS = [
  ".github/workflows/**",
  ".github/actions/**",
  ".gitlab-ci.yml",
  ".circleci/**",
  "azure-pipelines*.yml",
  "**/Jenkinsfile",
  ".claude/**",
  ".cursor/**",
  ".windsurf/**",
  "**/AGENTS.md",
  "**/CLAUDE.md",
  "**/GEMINI.md",
  ".github/copilot-instructions.md",
  ".github/instructions/**",
] as const;

/**
 * The baseline for every committing mode outside {@link GUARDED_MODE_NAMES} (Task, Fix, Build,
 * ResolveConflicts, AddressReviews, and a run that never selected a mode): refuse a push that
 * changed a CI definition or an agent-instruction file. These modes do what a collaborator asks,
 * so they have no allow-list, but a hijacked prompt must not be able to ship a workflow that
 * runs with the repository's secrets. The operator opts a path in by naming it in
 * `allowed_paths`. Guarded modes are bounded by {@link enforceRemediationPaths} instead.
 * Fails closed when the run-start baseline cannot be established.
 */
export function enforceCiPathBaseline(ctx: GuardrailContext): void {
  if (isGuardedMode(ctx)) return;
  const base = runStartSha(ctx);
  if (!base) {
    throw new Error(
      "push blocked (CI-path guardrail): could not establish the run-start commit to verify no CI or agent-instruction file was changed. " +
        "Ensure the run started from a clean checkout.",
    );
  }
  const operatorAllowed = ctx.payload.allowedPaths ?? [];
  const violations = changedFilesSinceRunStart(ctx).filter(
    (f) =>
      matchesDenied(f, CI_AND_AGENT_PATHS) &&
      !(operatorAllowed.length > 0 && matchesDenied(f, operatorAllowed)),
  );
  if (violations.length > 0) {
    throw new Error(
      "push blocked (CI-path guardrail): this run changed a CI definition or an agent-instruction file. " +
        "Such a file runs with the repository's secrets or steers the next agent run, so it is not pushed unless the workflow names it in `allowed_paths`. " +
        "Revert these and leave them for a human:\n" +
        violations.map((v) => `  - ${v}`).join("\n"),
    );
  }
}

/**
 * Whether the operator's `allowed_paths` names a workflow file, which is the only thing that lets
 * a run push one (see {@link enforceCiPathBaseline}; a guarded mode's list replaces the Terraform
 * default, so it opts in the same way). The git token is requested with `workflows: write` only
 * when this holds: a run that may not push a workflow has no use for the permission, so a hijacked
 * run cannot plant one by bypassing the push gate. Fails closed: no list, no permission.
 */
export function operatorAllowsWorkflowPaths(allowedPaths: readonly string[] | undefined): boolean {
  if (!allowedPaths || allowedPaths.length === 0) return false;
  // a glob that covers a workflow directory (`.github/**`, `**/*.yml`), or one that names a file in it
  return (
    [".github/workflows/probe.yml", ".github/workflows/probe.yaml"].some((p) =>
      matchesDenied(p, allowedPaths),
    ) ||
    allowedPaths.some((g) =>
      g
        .toLowerCase()
        .replace(/^\.?\//, "")
        .startsWith(".github/workflows/"),
    )
  );
}

// --- protected-resource allowlist -------------------------------------

/** glob patterns marking files the fixer must NEVER auto-modify (prod state,
 * data stores, anything sensitive). The inverse of `allowed_paths`. */
export function resolveProtectedPaths(ctx: GuardrailContext): string[] {
  return [...(ctx.payload.protectedPaths ?? []), ...carveOutDeniedPaths(ctx)];
}

/**
 * Block a push that touched any file matching `protected_paths`. This is the
 * inverse of the allow-list: a changed file matching a protected glob fails the
 * push, even though it's a `.tf`/`.tfvars` the allow-list would otherwise permit.
 * No-op when `protected_paths` is unset or outside a guarded mode. Fails closed:
 * if the run-start baseline can't be established it refuses, same as
 * `enforceRemediationPaths`.
 */
export function enforceProtectedPaths(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  const protectedGlobs = resolveProtectedPaths(ctx);
  if (protectedGlobs.length === 0) return;

  const base = runStartSha(ctx);
  if (!base) {
    throw new Error(
      "push blocked (protected-paths guardrail): could not establish the run-start commit to verify no protected path was modified. " +
        "Ensure the run started from a clean checkout.",
    );
  }

  const changed = changedFilesSinceRunStart(ctx);
  const violations = changed.filter((f) => matchesDenied(f, protectedGlobs));
  if (violations.length > 0) {
    throw new Error(
      `push blocked (protected-paths guardrail): this run modified files matching the protected_paths globs [${protectedGlobs.join(", ")}], ` +
        `which are marked never-auto-modify. Revert these and leave them for a human:\n` +
        violations.map((v) => `  - ${v}`).join("\n"),
    );
  }
  log.info(`» protected-paths guardrail ok (no change matched [${protectedGlobs.join(", ")}])`);
}

// --- read-only (vendored) module guard --------------------------------

/** globs marking FETCHED (vendored) module code — a private cross-repo `git::`
 * module (refactor b.1) or a third-party registry module (b.4) that `terraform
 * init` resolved into the local module cache. The refactor contract is that such
 * a module is READ-ONLY: a concern inside it is fixed at the CALL SITE via inputs,
 * never by editing the vendored copy, and a separate-repo b.1 module must never
 * receive a write change. This is the code-level backing for that rule. */
export const VENDORED_MODULE_PATHS = [
  "**/.terraform/modules/**",
  "**/.external_modules/**",
] as const;

/**
 * Block a push that committed an edit to FETCHED (vendored) module code. The
 * Terraform-only allow-list (any `.tf` file, at any depth) would otherwise PERMIT
 * `.terraform/modules/<x>/main.tf`, so without this a refactor could silently
 * vendor-and-edit a read-only module's source — exactly what the b.1/b.4 contract
 * forbids ("never open a write PR against a read-only module repo; never edit
 * vendored module code"). Engages only in a guarded mode; fails closed on a
 * missing baseline, like {@link enforceRemediationPaths}. No-op when nothing under
 * the module cache was committed (the normal case — it's usually gitignored).
 */
export function assertNoVendoredModuleEdits(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  const base = runStartSha(ctx);
  if (!base) {
    throw new Error(
      "push blocked (read-only module guardrail): could not establish the run-start commit to verify no vendored module code was edited. Ensure the run started from a clean checkout.",
    );
  }
  const changed = changedFilesSinceRunStart(ctx);
  const violations = changed.filter((f) => isPathAllowed(f, [...VENDORED_MODULE_PATHS]));
  if (violations.length > 0) {
    throw new Error(
      "push blocked (read-only module guardrail): this run modified FETCHED module code under the local " +
        "module cache. A module in a separate repo (b.1) or a third-party registry module (b.4) is READ-ONLY — " +
        "fix a module-internal concern at the CALL SITE via the module's inputs, never by editing the vendored " +
        "copy. Revert these:\n" +
        violations.map((v) => `  - ${v}`).join("\n"),
    );
  }
  log.info("» read-only module guardrail ok (no vendored module code was edited)");
}
