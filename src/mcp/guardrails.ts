import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { errorMessage } from "@infraweaver-io/core/errors";
import { resolveEnv } from "@infraweaver-io/core/secrets";
import { globToRegex, isPathAllowed } from "@infraweaver-io/sandbox/glob";
import { $ } from "@infraweaver-io/sandbox/shell";
import { COST_FILE, PRODUCT_NAME } from "#app/brand";
import { gitShowManyOrNull } from "#app/mcp/gitShow";
import { walkFilesBySuffixDetailed } from "#app/mcp/modules";
import { groupIdFromBranch } from "#app/mcp/staleFix";
import {
  type DialectMarker,
  findDialectMarkers,
  foreignDialectIntroductions,
} from "#app/mcp/terraform/dialect";
import { isUnchangedEmittedArtefact } from "#app/mcp/terraform/emittedArtefacts";
import { addressKey, stripIndices } from "#app/mcp/terraform/refactor/addresses";
import { type MovedBlock, parseMovedBlocks } from "#app/mcp/terraform/refactor/movedBlocks";
import { parseResourcesWithArgs } from "#app/mcp/terraform/refactor/resources";
import { readWorkingTree, workingTreeFingerprint } from "#app/mcp/terraform/refactor/workspace";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import type { SourceFile } from "#app/mcp/terraform/tree";
import {
  type ConstraintChange,
  describeAfter,
  guardVersionConstraints,
} from "#app/mcp/terraform/versionGuard";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import type { RunContextData } from "#app/utils/cloud/runContextData";
import type { ResolvedPayload } from "#app/utils/config/payload";
import type { OctokitWithPlugins } from "#app/utils/github/github";
import { resolveToolSelection } from "#app/utils/prompt/toolSelection";
import { parseDiffLines } from "#app/utils/unifiedDiff";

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
const MODERNIZE_DEPRECATED_MODE = "ModernizeDeprecated";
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
 * outside the Terraform-only default). */
export const TERRATEST_ALLOWED_PATHS = [
  "**/*_test.go",
  "**/*.tftest.hcl",
  "test/**",
  "tests/**",
  "go.mod",
  "go.sum",
] as const;

/** doc paths writable only when the `docs` input is enabled — the
 * terraform_module_docs surface. Deliberately narrow: module READMEs and the
 * infraweaver docs dir only; the repo root README and arbitrary `docs/**` stay
 * blocked even with the input on (fail-closed, mirroring the Terratest
 * carve-out above). */
export const DOCS_ALLOWED_PATHS = ["modules/**/README.md", "docs/infraweaver/**/*.md"] as const;

/** the cost artifact, writable only by the CostOptimization mode. A
 * single exact filename rather than a glob — the same fail-closed narrowness as
 * the docs carve-out, so no other markdown becomes writable by accident. */
export const COST_ALLOWED_PATHS = [COST_FILE] as const;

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

function isGuardedMode(ctx: GuardrailContext): boolean {
  return isGuardedModeName(ctx.toolState.selectedMode);
}

export function resolveAllowedPaths(ctx: GuardrailContext): string[] {
  const configured = ctx.payload.allowedPaths;
  const base = configured && configured.length > 0 ? [...configured] : [...DEFAULT_ALLOWED_PATHS];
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
  if (ctx.toolState.selectedMode === COST_OPTIMIZATION_MODE) base.push(...COST_ALLOWED_PATHS);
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
    const sha = $("git", ["rev-parse", ref], { log: false });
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
 * Environment that makes git print a changed path as the bytes it holds. By
 * default git quotes and octal-escapes a non-ASCII path (`"m\303\263dulos/main.tf"`),
 * which then matches no allow-list glob and no extension test, so a legitimate
 * edit under such a path is refused with an error the agent cannot act on.
 */
const PLAIN_PATHS_ENV: Record<string, string> = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "core.quotePath",
  GIT_CONFIG_VALUE_0: "false",
};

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
  const out = $("git", ["diff", "--no-renames", "--name-only", base, "HEAD"], {
    log: false,
    env: PLAIN_PATHS_ENV,
  });
  const files = out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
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
    top = $("git", ["rev-parse", "--show-toplevel"], { log: false });
  } catch {
    return false;
  }
  try {
    blob = $("git", ["rev-parse", `HEAD:${file}`], { log: false });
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
  const outside = changed.filter((f) => !isPathAllowed(f, allowed));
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

// --- protected-resource allowlist -------------------------------------

/** glob patterns marking files the fixer must NEVER auto-modify (prod state,
 * data stores, anything sensitive). The inverse of `allowed_paths`. */
export function resolveProtectedPaths(ctx: GuardrailContext): string[] {
  return ctx.payload.protectedPaths ?? [];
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
  const violations = changed.filter((f) => isPathAllowed(f, protectedGlobs));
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

// --- secrets-safe diff scan -------------------------------------------

export interface SecretHit {
  file: string;
  line: number;
  rule: string;
}

/**
 * High-signal secret detectors applied to lines a fix ADDED. Kept deliberately
 * narrow (low false-positive) — the goal is to stop a "fix" that hardcodes a
 * literal credential (e.g. resolving a "use a variable" finding by pasting the
 * secret), not to be a general-purpose scanner. Each entry is [rule, regex].
 */
const SECRET_VALUE_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["aws-access-key-id", /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/],
  ["pem-private-key", /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/],
  ["gcp-api-key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["github-token", /\bgh[pousr]_[0-9A-Za-z]{36,}\b/],
  ["slack-token", /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/],
  ["private-key-pem-block", /-----BEGIN PRIVATE KEY-----/],
];

// an HCL/tfvars assignment of a STRING LITERAL to a secret-named attribute, e.g.
// `password = "hunter2"` or `secret_access_key = "AKIA..."`. The captured value is
// filtered in code (see scanDiffForSecrets) to exclude empty strings and any value
// containing a Terraform interpolation `${...}` — references like `= var.x` /
// `= local.y` already fail the quoted-value match. Only a real inlined literal trips it.
const SENSITIVE_ASSIGNMENT =
  /\b(?:password|passwd|secret|secret_key|secret_access_key|access_key|api_key|apikey|auth_token|access_token|private_key|client_secret|credential|connection_string)\b\s*[=:]\s*"([^"]*)"/i;

/**
 * Scan a unified `git diff` for inlined secrets on ADDED lines only. Tracks the
 * current file from `+++ b/<path>` headers and the new-side line number from
 * `@@` hunk headers, so each hit carries an accurate `file:line`. Pure — the
 * guardrail feeds it `git diff` output. Removed/context lines are ignored (a
 * secret already in the base isn't this run's doing).
 */
export function scanDiffForSecrets(diff: string): SecretHit[] {
  const hits: SecretHit[] = [];
  let file = "(unknown)";
  for (const line of parseDiffLines(diff)) {
    if (line.kind === "file") {
      file = line.path === "/dev/null" ? "(deleted)" : line.path;
      continue;
    }
    if (line.kind !== "add") continue;
    const content = line.text;
    for (const [rule, re] of SECRET_VALUE_PATTERNS) {
      if (re.test(content)) hits.push({ file, line: line.newLine, rule });
    }
    // only a real inlined literal trips it: skip empty strings and any value
    // carrying a `${...}` interpolation — including one with literal text before
    // the interpolation (e.g. `connection_string = "postgres://u:${var.pw}@h"`),
    // which the prior first-char-only exclusion wrongly flagged and dead-ended.
    const secretValue = content.match(SENSITIVE_ASSIGNMENT)?.[1];
    if (secretValue && !secretValue.includes("${")) {
      hits.push({ file, line: line.newLine, rule: "hardcoded-secret-assignment" });
    }
  }
  return hits;
}

/**
 * Parse a `gitleaks detect --report-format json` report (an array of finding
 * objects) into the shared `SecretHit` shape. Pure, so it's unit-testable
 * without the binary. `gitleaks:` prefixes the rule so a hit's engine is
 * obvious next to the built-in detectors. Tolerates an empty / non-array report.
 */
export function parseGitleaksReport(json: string): SecretHit[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const hits: SecretHit[] = [];
  for (const f of parsed as Array<Record<string, unknown>>) {
    const file = typeof f.File === "string" && f.File ? f.File : "(unknown)";
    const line = typeof f.StartLine === "number" ? f.StartLine : 0;
    const rule = typeof f.RuleID === "string" && f.RuleID ? f.RuleID : "secret";
    hits.push({ file, line, rule: `gitleaks:${rule}` });
  }
  return hits;
}

/**
 * Optional deeper secret scan via the external `gitleaks` binary, opt-in through
 * the `gitleaks` action input. Best-effort: returns `null` when gitleaks isn't
 * installed or can't run (the built-in scanner already provides the fail-closed
 * baseline, so an absent gitleaks degrades to "built-in only" rather than
 * failing the push). Scans the commits this run added (`<base>..HEAD`) and uses
 * `--exit-code 0` so a leak doesn't make the process exit non-zero — we read the
 * JSON report instead. Restricted env, so no secret leaks into the subprocess.
 */
function scanWithGitleaks(ctx: GuardrailContext, base: string): SecretHit[] | null {
  const reportPath = join(ctx.tmpdir, `gitleaks-report-${process.pid}.json`);
  const cwd = ctx.payload.cwd ?? process.cwd();
  const result = spawnSync(
    "gitleaks",
    [
      "detect",
      "--source",
      ".",
      "--log-opts",
      `${base}..HEAD`,
      "--report-format",
      "json",
      "--report-path",
      reportPath,
      "--exit-code",
      "0",
      "--no-banner",
      "--redact",
    ],
    {
      cwd,
      encoding: "utf-8",
      env: resolveEnv("restricted") as NodeJS.ProcessEnv,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (result.error) {
    const missing = (result.error as NodeJS.ErrnoException).code === "ENOENT";
    log.warning(
      missing
        ? "» gitleaks requested but not installed — falling back to the built-in secret scanner only"
        : `» gitleaks could not run (${result.error.message}) — built-in secret scanner still enforced`,
    );
    return null;
  }
  try {
    const report = readFileSync(reportPath, "utf8");
    return parseGitleaksReport(report);
  } catch {
    // no report file written usually means a clean scan; treat as no hits.
    return [];
  } finally {
    try {
      rmSync(reportPath, { force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
}

/**
 * Block a push whose diff (since run start) inlines a secret. Reuses the same
 * run-start baseline as the path guardrail. No-op outside a guarded mode. Fails
 * closed on a missing baseline. The diff is read with `$` (restricted env), so
 * no secret leaks into the subprocess.
 *
 * The built-in detectors always run (the deterministic, fail-closed baseline).
 * When the operator opts in via the `gitleaks` input, gitleaks ALSO runs for
 * deeper coverage and its hits are merged — but its absence never weakens the
 * baseline (see scanWithGitleaks).
 */
export function assertNoSecretsInDiff(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  const base = runStartSha(ctx);
  if (!base) {
    throw new Error(
      "push blocked (secret-scan guardrail): could not establish the run-start commit to scan the diff for inlined secrets. " +
        "Ensure the run started from a clean checkout.",
    );
  }
  const diff = $("git", ["diff", base, "HEAD"], { log: false });
  const hits = scanDiffForSecrets(diff);

  // optional deeper engine — merged on top of the built-in baseline. Opted in
  // via the `gitleaks` input OR by naming "gitleaks" in the unified tools_enabled
  // list; an explicit `-gitleaks` there turns it back off.
  const gitleaksEnabled = resolveToolSelection(ctx.payload).enabled("gitleaks");
  if (gitleaksEnabled) {
    const gitleaksHits = scanWithGitleaks(ctx, base);
    if (gitleaksHits) hits.push(...gitleaksHits);
  }

  if (hits.length > 0) {
    throw new Error(
      `push blocked (secret-scan guardrail): the change appears to inline ${hits.length} secret(s) — a fix must reference a variable/secret store, never paste a literal. ` +
        `Remove or parameterise these and re-push:\n` +
        hits.map((h) => `  - ${h.file}:${h.line} (${h.rule})`).join("\n"),
    );
  }
  log.info(
    `» secret-scan guardrail ok (no inlined secrets in the diff${gitleaksEnabled ? ", built-in + gitleaks" : ""})`,
  );
}

/**
 * Block a push that introduces IaC syntax exclusive to a binary this repo shows
 * no sign of using (TOFU-1).
 *
 * The Terraform-dialect write allow-list already stops us CREATING a file the
 * customer's runner would ignore; this is the other half — writing OpenTofu-only
 * syntax into a repo that runs Terraform (or Terraform 1.14-only syntax into one
 * that runs OpenTofu), which parses fine here and fails at their `init`.
 *
 * The test is relative, never absolute: whatever dialect the repo already
 * demonstrates, we may keep using. A repo that demonstrates neither gets the
 * conservative answer — introduce nothing exclusive — because at that point a
 * choice is a guess about someone else's pipeline.
 *
 * Fails OPEN on a missing run-start baseline, unlike the secret gate: an inlined
 * secret is unrecoverable once pushed, whereas a dialect slip fails loudly and
 * harmlessly in the customer's own `init`, and blocking every push on a baseline
 * we could not read would trade a real fix for a hypothetical one. It fails open
 * for the same reason on a TRUNCATED evidence walk — see below.
 */
export function assertNoForeignDialectIntroduced(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  const base = runStartSha(ctx);
  if (!base) {
    log.info("» dialect guardrail skipped — no run-start baseline to compare against");
    return;
  }
  // `--no-renames` for the reason `changedFilesSinceRunStart` documents, and it
  // is load-bearing HERE in a way it is nowhere else: with detection on, git
  // reports a rename as the NEW path alone, so `git mv env/main.tf
  // envs/dev/main.tf` yields one changed file whose `before` is empty at that
  // path — and every dialect marker the file already carried reads as one this
  // run introduced. The old path is what proves the repo already used that
  // dialect, so it must be in the diff.
  const names = $("git", ["diff", "--no-renames", "--name-only", base, "HEAD"], {
    log: false,
    env: PLAIN_PATHS_ENV,
  })
    .split("\n")
    .map((l) => l.trim().replace(/\\/g, "/"))
    .filter((l) => l.endsWith(".tf") || l.endsWith(".tofu"));
  if (names.length === 0) return;

  const changedSet = new Set(names);
  // one read of each tree, not one `git show` per file and ref. A read that fails throws
  // and blocks the push: an unreadable tree is not an empty one.
  const readAt = (ref: string): Map<string, string> =>
    new Map([...gitShowManyOrNull(ref, names)].map(([file, text]) => [file, text ?? ""] as const));
  const beforeText = readAt(base);
  const afterText = readAt("HEAD");
  // absent at a ref — a file this run created (or deleted) — reads as empty
  const changed = names.map((file) => ({
    file,
    before: beforeText.get(file) ?? "",
    after: afterText.get(file) ?? "",
  }));

  // what the repo already demonstrated, from the files this run did NOT touch.
  //
  // The walk is BOUNDED (depth + file cap), and a partial evidence set cannot
  // carry this gate's claim. "This repository shows no sign of that dialect" read
  // off a tree we only half-walked says we did not look, not that it is not
  // there — and on a monorepo whose one OpenTofu-demonstrating file fell past the
  // cap, every subsequent OpenTofu edit would be refused as foreign. So a walk
  // that was cut short skips the gate, the same fail-open posture as the missing
  // baseline above.
  const established: DialectMarker[] = [];
  const cwd = ctx.payload.cwd ?? process.cwd();
  const walks = [walkFilesBySuffixDetailed(cwd, ".tf"), walkFilesBySuffixDetailed(cwd, ".tofu")];
  const cutShort = walks.find((w) => w.truncated !== null)?.truncated;
  if (cutShort) {
    // a WARNING, not an info line: the skip means a whole gate went dark for
    // this push, and an operator scanning the log should see that cost.
    log.warning(
      `» dialect guardrail skipped — evidence walk truncated (${
        cutShort.reason === "file-cap"
          ? `hit the ${cutShort.cap}-file cap`
          : `refused a directory past the ${cutShort.maxDepth}-level depth limit`
      }); foreign-dialect introduction is not being checked for this push`,
    );
    return;
  }
  for (const rel of walks.flatMap((w) => w.files)) {
    const file = rel.replace(/\\/g, "/");
    if (changedSet.has(file)) continue;
    try {
      established.push(...findDialectMarkers(readFileSync(join(cwd, rel), "utf8"), file));
    } catch {
      /* unreadable file — smaller evidence set, never a wrong one */
    }
  }

  const introduced = foreignDialectIntroductions(changed, established);
  if (introduced.length > 0) {
    throw new Error(
      "push blocked (dialect guardrail): the change introduces syntax exclusive to a binary this " +
        "repository shows no sign of using, so it would parse here and fail in the customer's own " +
        "`init`. Rewrite these using constructs the repo already uses:\n" +
        introduced.map((m) => `  - ${m.file}:${m.line} ${m.detail} — ${m.dialect}-only`).join("\n"),
    );
  }
  log.info("» dialect guardrail ok (no cross-dialect syntax introduced)");
}

/** resource addresses the operator has explicitly allowed to be destroyed/replaced. */
function resolveAllowReplace(ctx: GuardrailContext): string[] {
  return ctx.payload.allowReplace ?? [];
}

function isReplaceAllowed(address: string, allowList: string[]): boolean {
  return allowList.some(
    (a) => a === "*" || a === "all" || a === address || globToRegex(a).test(address),
  );
}

/** Split a plan's stateful destroy/replace set by whether the operator's
 *  `allow_replace` list covers each address. `blocked` is what
 *  {@link assertNoBlockedDestroy} throws on at push — surfacing it at plan time
 *  lets a committing mode abandon BEFORE the wasted commit/push round-trip. */
export function partitionStatefulDestroy<T extends { address: string }>(
  stateful: T[],
  allowList: string[],
): { blocked: T[]; allowed: T[] } {
  const blocked: T[] = [];
  const allowed: T[] = [];
  for (const r of stateful) {
    (isReplaceAllowed(r.address, allowList) ? allowed : blocked).push(r);
  }
  return { blocked, allowed };
}

/**
 * G8 — block a push whose diff moves a provider or registry-module version
 * constraint across a MAJOR without a human, or widens one so it FLOATS across
 * majors.
 *
 * This existed only as prose before: `terraform_version_currency` computes
 * `majors_behind` and its tool description tells the model to apply a major bump
 * "only with a `needs-human` label". An instruction handed to a model holds
 * until the model has an off day, and a provider major renames arguments and
 * removes blocks — the failure is a repo that no longer plans.
 *
 * DERIVED FROM GIT, NOT FROM A TOOL CALL. Every other signal a push guardrail
 * reads is recorded by a tool the agent chose to run; this one re-reads the two
 * trees itself, so it cannot be sidestepped by not calling anything. The push
 * path has already refused a dirty working tree by this point, so HEAD is the
 * after-tree.
 *
 * TWO VERDICTS, DELIBERATELY UNEQUAL:
 *
 *  - **floats across majors** (`>= 4.0`, or the constraint removed entirely) is
 *    refused outright and `allow_major_upgrade` does not unlock it. The product
 *    scope says it "will not float a constraint across a major version", and
 *    this guard only fires on constraints the RUN changed — so refusing costs a
 *    customer nothing they already had, and permits nothing we promised not to
 *    do.
 *  - **crosses a major** (`~> 5.0` → `~> 6.0`) is legitimate, valuable work that
 *    is simply not autonomous. It is refused by default and unlocked per
 *    provider/module by `allow_major_upgrade`, mirroring `allow_replace`.
 *
 * No-op outside guarded modes, and no-op when no Terraform-dialect source
 * changed.
 *
 * `.tofu` counts here for the same reason it counts in `DEFAULT_ALLOWED_PATHS`,
 * and the two MUST move together: a `required_providers` block is valid in a
 * `.tofu` file, and on a shadow-file repo it is the file OpenTofu actually
 * loads. Filtering to `.tf` alone once the write surface included `.tofu` left
 * this guard bypassable by putting the floated constraint in the other dialect's
 * file — `changed.length === 0` returns early and nothing is checked.
 * `.tfvars` is still excluded: it carries values, never version constraints.
 */
export function assertNoUnreviewedMajorBump(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  const base = runStartSha(ctx);
  if (!base) return;

  const changed = changedFilesSinceRunStart(ctx).filter(
    (f) => f.endsWith(".tf") || f.endsWith(".tofu"),
  );
  if (changed.length === 0) return;

  const readAt = (ref: string): SourceFile[] => {
    const out: SourceFile[] = [];
    for (const [path, hcl] of gitShowManyOrNull(ref, changed)) {
      // a file added or deleted this run has no content at one of the two refs;
      // an absent side is simply omitted, which the constraint diff already
      // treats as "no constraint there".
      if (hcl !== null) out.push({ path, hcl });
    }
    return out;
  };

  const verdict = guardVersionConstraints(readAt(base), readAt("HEAD"));
  if (verdict.floating.length > 0) {
    throw new Error(
      `push blocked (Terraform-only guardrail): this change makes ${verdict.floating.length} version ` +
        `constraint(s) admit MORE THAN ONE MAJOR, so a later \`terraform init\` can install a new major ` +
        `with no commit in this repo — the one thing pinning exists to prevent. Pin each to a single ` +
        `major (\`~> 5.0\`) or an exact version. This is not unlockable by \`allow_major_upgrade\`:\n` +
        verdict.floating
          .map((c) => `  - ${c.kind} ${c.name}: '${c.before ?? "(none)"}' → '${describeAfter(c)}'`)
          .join("\n"),
    );
  }

  const allow = ctx.payload.allowMajorUpgrade ?? [];
  // an operator names a dependency by what it IS — `terraform-aws-modules/s3-bucket/aws`,
  // `hashicorp/aws` — as readily as by the call or local name this repo gives it
  const allowed = (c: ConstraintChange) =>
    isReplaceAllowed(c.name, allow) || (c.source !== null && isReplaceAllowed(c.source, allow));
  const blocked = verdict.crossing.filter((c) => !allowed(c));
  if (blocked.length === 0) {
    if (verdict.crossing.length > 0) {
      log.info(
        `» major-bump guardrail ok (${verdict.crossing.length} major upgrade(s) allowed via allow_major_upgrade)`,
      );
    }
    return;
  }
  throw new Error(
    `push blocked (Terraform-only guardrail): this change moves ${blocked.length} version constraint(s) ` +
      `ACROSS A MAJOR. A provider/module major renames arguments and removes blocks, so the upgrade needs a ` +
      `human to review the interface change — it is real work, but it is not autonomous work. Either revert ` +
      `the constraint to its original major, or, if the upgrade is genuinely intended, set the ` +
      `\`allow_major_upgrade\` input to include the name or source:\n` +
      blocked
        .map(
          (c) =>
            `  - ${c.kind} ${c.name}${c.source ? ` (${c.source})` : ""}: '${c.before}' → '${c.after}'`,
        )
        .join("\n"),
  );
}

/**
 * Block a push that `terraform_plan` showed would DELETE or REPLACE a stateful
 * (data-bearing) resource — RDS, S3, EBS, a SQL database, etc. A best-practice
 * remediation should never destroy data; if the replacement is genuinely
 * intended the operator opts in per-resource via the `allow_replace` input
 * (an address, a glob, or `*`/`all`). No-op outside guarded modes. When no plan
 * ran (no cloud credentials — `terraform_plan` degraded green), there is no
 * evidence to act on and nothing is blocked: this gate engages only on what the
 * plan actually reported, so it strengthens the run when creds are wired and is
 * silent otherwise.
 */
export function assertNoBlockedDestroy(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  const planned = scanSessionOf(ctx.toolState).plannedDestroy;
  if (!planned || planned.stateful.length === 0) return;

  const allow = resolveAllowReplace(ctx);
  const { blocked } = partitionStatefulDestroy(planned.stateful, allow);
  if (blocked.length === 0) {
    log.info(
      `» destroy-block guardrail ok (${planned.stateful.length} stateful destroy/replace allowed via allow_replace)`,
    );
    return;
  }
  throw new Error(
    `push blocked (Terraform-only guardrail): terraform plan shows this change would DESTROY or REPLACE ` +
      `${blocked.length} stateful resource(s), which would likely cause data loss — a best-practice ` +
      `remediation should not. Abandon this change, or, ONLY if the replacement is genuinely intended, ` +
      `set the \`allow_replace\` input to include the resource address(es):\n` +
      blocked.map((r) => `  - ${r.address} (${r.action}, ${r.type})`).join("\n"),
  );
}

/**
 * `moved {}` blocks this run ADDED — the relocations it is proposing.
 *
 * Read from git at both refs rather than from the working tree, because the
 * question is what CHANGED: a repo that already carried `moved {}` blocks from
 * an earlier refactor would otherwise look like it were relocating on every
 * subsequent run. Keyed by `from → to`, so re-formatting an existing block is
 * not an addition and moving one between files is not two.
 *
 * Returns [] when the baseline can't be established, which cannot happen at the
 * push choke point: `enforceRemediationPaths` runs first and refuses outright.
 */
function addedMovedBlocks(ctx: GuardrailContext, changed: string[]): MovedBlock[] {
  const base = runStartSha(ctx);
  if (!base) return [];
  const at = (ref: string): MovedBlock[] =>
    [...gitShowManyOrNull(ref, changed).values()].flatMap((hcl) =>
      hcl === null ? [] : parseMovedBlocks(hcl),
    );
  const key = (m: MovedBlock) => `${m.from}=>${m.to}`;
  const before = new Set(at(base).map(key));
  const out: MovedBlock[] = [];
  for (const block of at("HEAD")) {
    if (!before.has(key(block))) out.push(block);
  }
  return out;
}

/**
 * Block a push whose diff RENAMES a resource without saying so.
 *
 * The scope's state-safety promise — a refactor is a state MOVE, never a
 * destroy and recreate — was enforced only inside the two refactor modes, and
 * only through the equivalence proof. Every other guarded mode could change a
 * resource address and ship it: nothing at push time read Terraform at all
 * beyond `moved {}` blocks, version constraints and file paths. A renamed
 * address is a destroy and a create on the next apply, and the destroy gate
 * cannot see it either — that one needs a plan (cloud credentials) and acts
 * only on STATEFUL types, so a renamed security group or IAM role passes it
 * silently.
 *
 * WHAT COUNTS AS A SUSPECTED RENAME, and why the test is deliberately narrow: a
 * resource of some type disappears from a directory while another of the SAME
 * type appears in it, in the same run. Terraform's unit of configuration is the
 * directory, not the file, so moving a block between files in one directory is
 * correctly invisible here. A pure delete is not a rename (nothing replaced it —
 * that is the destroy gate's subject), and a pure add is not one either.
 * A type CHANGE is not a rename: `aws_launch_configuration` →
 * `aws_launch_template`, the S3 v4 split, and the dependency packs'
 * `resource_renamed` transforms all move to a different type, so none of them
 * pair — which is what keeps ModernizeDeprecated and UpdateDependencies clean.
 *
 * TWO WAYS PAST IT, both explicit. Write the `moved {}` block (the change was a
 * relocation — say so and it is a state move), or name the address in
 * `allow_replace` (the replacement is genuinely intended, the same input and
 * the same reasoning as the destroy gate). Neither is a flag that turns the
 * gate off; both are statements about the change.
 *
 * DERIVED FROM GIT, like the major-bump guard: it re-reads both trees rather
 * than trusting a tool the agent chose to run, so skipping a tool cannot
 * sidestep it. The push path has already refused a dirty working tree, so HEAD
 * is the after-tree. The diff it reads is `--no-renames`, without which a run
 * that renamed the FILE as well as the resource inside it reported only the new
 * path — the old file was never read, so the disappearance was invisible and the
 * rename shipped ungated.
 *
 * KNOWN, DELIBERATE GAPS. A relocation ACROSS directories forms no same-dir
 * pair and is not caught here (in the refactor modes the equivalence proof
 * covers it; elsewhere it is out of reach of a header-level read). Instance
 * keys are not modelled — headers carry no keys, so a `count`→`for_each`
 * conversion keeps its name and never pairs. And the unguarded modes (Build,
 * Task) stay unguarded: they are operator-driven work, not a proposed refactor.
 */
export function assertNoUncoveredRename(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  const base = runStartSha(ctx);
  if (!base) return;

  const changed = changedFilesSinceRunStart(ctx).filter(
    (f) => f.endsWith(".tf") || f.endsWith(".tofu"),
  );
  if (changed.length === 0) return;

  // One pass per ref reads BOTH what a directory declares and what it relocates:
  // the rename test and its coverage test are the same two trees, and reading
  // them twice would double the git calls for no new information.
  //
  // `<dir>` → the `<type>.<name>` set that directory declares. A Terraform
  // configuration is a DIRECTORY of files, so a block moving between two files
  // of the same directory must not read as removed-and-added.
  const treeAt = (ref: string) => {
    const byDir = new Map<string, Map<string, Set<string>>>();
    const moved = new Map<string, Set<string>>();
    for (const [path, hcl] of gitShowManyOrNull(ref, changed)) {
      // null = absent at this ref (added or deleted here): no resources, no moves.
      // Any other git failure throws, so the gate fails closed.
      if (!hcl) continue;
      const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".";
      const byType = byDir.get(dir) ?? new Map<string, Set<string>>();
      for (const r of parseResourcesWithArgs(hcl)) {
        const names = byType.get(r.type) ?? new Set<string>();
        names.add(r.name);
        byType.set(r.type, names);
      }
      byDir.set(dir, byType);
      // instance suffixes stripped: a `for_each` migration writes one block per
      // key and every one describes the same relocation of the same block.
      //
      // Kept PER DIRECTORY for the same reason the resources are: a `moved {}`
      // block is read by the configuration that contains it, so one written in
      // `env/dev` says nothing about a disappearance in `env/prod`.
      const declaredHere = moved.get(dir) ?? new Set<string>();
      for (const mv of parseMovedBlocks(hcl)) declaredHere.add(addressKey(stripIndices(mv.from)));
      moved.set(dir, declaredHere);
    }
    return { byDir, moved };
  };

  const before = treeAt(base);
  const after = treeAt("HEAD");
  // only blocks this RUN added declare this run's relocations — a repo carrying
  // moves from an earlier refactor is not relocating now.
  const declaredIn = (dir: string) => {
    const had = before.moved.get(dir);
    return new Set([...(after.moved.get(dir) ?? [])].filter((m) => !had?.has(m)));
  };
  const allow = resolveAllowReplace(ctx);

  const suspected: { dir: string; from: string; to: string[] }[] = [];
  for (const [dir, beforeTypes] of before.byDir) {
    const afterTypes = after.byDir.get(dir);
    if (!afterTypes) continue;
    const declared = declaredIn(dir);
    for (const [type, beforeNames] of beforeTypes) {
      const afterNames = afterTypes.get(type);
      if (!afterNames) continue;
      const removed = [...beforeNames].filter((n) => !afterNames.has(n)).sort();
      const added = [...afterNames].filter((n) => !beforeNames.has(n)).sort();
      if (removed.length === 0 || added.length === 0) continue;
      for (const name of removed) {
        const address = `${type}.${name}`;
        const qualified = dir === "." ? address : `${dir}/${address}`;
        if (declared.has(address)) continue;
        if (isReplaceAllowed(address, allow) || isReplaceAllowed(qualified, allow)) continue;
        suspected.push({ dir, from: address, to: added.map((n) => `${type}.${n}`) });
      }
    }
  }

  if (suspected.length === 0) {
    log.info("» rename guardrail ok (no uncovered resource rename in the diff)");
    return;
  }
  throw new Error(
    `push blocked (state-safety guardrail): this change REMOVES ${suspected.length} resource ` +
      "address(es) while adding another of the same type in the same directory — a rename, which " +
      "Terraform applies as a DESTROY and a CREATE, not a move. Either declare the relocation with " +
      "a `moved {}` block (write it directly, or with terraform_generate_moved where this run " +
      "offers it) so state carries over, or, ONLY if the " +
      "replacement is genuinely intended, name the address in the `allow_replace` input:\n" +
      suspected
        .map((s) => `  - ${s.dir}: ${s.from} disappeared; ${s.to.join(", ")} appeared`)
        .join("\n"),
  );
}

/**
 * Refuse a **Refactor**-mode push that carries no proof AT ALL.
 *
 * {@link assertRefactorEquivalence} judges a recorded verdict, so it is silent on
 * the one case it cannot see: the check never ran. Skipping step 8 of the
 * checklist therefore left the push ungated — the mode's whole claim rested on
 * the model following its prompt, which is exactly the prompt-only weakness the
 * major-version guard was moved into code to remove.
 *
 * Four things satisfy this gate, because the mode ships that many proof shapes:
 *
 *   - a recorded `terraform_equivalence_check` verdict (b.1/b.2/b.3) — whatever
 *     it says; `assertRefactorEquivalence` then judges it;
 *   - `refactorProposedUnproven` (b.4, adopting a third-party module), the
 *     marker `terraform_emit_evidence` sets for a change that asserts NOTHING
 *     about runtime. b.4 must never run the equivalence check — equivalence is
 *     false there by construction — so the honest marker is its proof of
 *     honesty, and requiring it before the push is what stops a b.4 change
 *     reaching a reviewer with neither a proof nor a disclaimer;
 *   - `refactorReviewedPlan` (b.4's opt-in variant): where read-only credentials
 *     were supplied, the reviewed plan delta replaces the proposed-unproven
 *     marker — recorded via `terraform_emit_evidence` `reviewed_plan: true`,
 *     which refuses the claim unless a plan actually ran;
 *   - a recorded plan that was PURELY `moved` operations (`lastPlanPureMove`) —
 *     the strong corroboration of a b.1–b.3 relocation.
 *
 * What no longer satisfies it — the hole this list closes (2026-08-28) — is a
 * bare `lastPlanTotals`. Every `terraform_plan` records totals whatever they
 * say, so "any plan at all" let a Refactor run skip the equivalence check, plan
 * a destroy/recreate of non-stateful resources (which the destroy gate ignores
 * by design), and push a relocation with zero `moved {}` blocks. A plan may
 * stand in for the proof only when it is a pure move; anything else needs one
 * of the three explicit proofs above.
 *
 * BOTH plan-derived discharges are additionally bound to the tree being pushed
 * ({@link planDescribesPushedTree}). A plan is evidence about the tree it read,
 * and the agent keeps editing afterwards; without that binding, one clean
 * pure-move plan early in a run licensed every later edit — including the
 * cross-directory relocation the rename gate deliberately cannot pair. The two
 * explicit proofs need no such binding: the equivalence verdict is judged
 * against the trees it compared, and `proposed_unproven` asserts nothing about
 * runtime that a later edit could falsify.
 *
 * **RemediateAndRefactor is covered too, but on a narrower trigger.** A run of
 * that verb may legitimately do only the remediation half, which records neither
 * signal, so demanding a proof from every such run would refuse correct ones.
 * What the SESSION cannot distinguish, the DIFF can: a relocation is exactly a
 * `moved {}` block that was not there at run start. So for the combined verb the
 * gate fires only when the run ADDED one — which is the case that destroys
 * infrastructure when it is wrong, and is never something a remediation does.
 *
 * That trigger is deliberately partial, and the gap is stated rather than
 * papered over: an in-place idiomatic normalisation relocates nothing and so
 * adds no `moved {}`, meaning the combined verb can still ship one of those
 * unproven. It carries no destroy risk — no address changes — which is why the
 * narrower gate is worth having rather than holding out for a whole-design
 * answer. Refactor mode itself is covered on the broad trigger regardless.
 *
 * No-op when the run changed no Terraform-dialect file (a docs-only or empty
 * run has nothing to prove). A missing run-start baseline is not handled here:
 * `enforceRemediationPaths` runs first at the same choke point and already
 * refuses the push outright when the baseline can't be established.
 */
/**
 * Does the last plan still describe the tree about to be pushed?
 *
 * Both plan-derived discharges of the refactor proof gate are claims about a
 * SPECIFIC tree: "this plan was purely moves", "a human reviewed this plan".
 * Neither survives the agent editing afterwards, and it edits freely between
 * tools — so a run could plan a clean pure move, then relocate a resource across
 * directories (which the rename gate deliberately does not pair) with no
 * `moved {}` block, and push it on the earlier plan's authority.
 *
 * The comparison is the same fingerprint `terraform_equivalence_check` uses to
 * discard stale plan pairings, computed the same way over the same file set. The
 * push path has already refused a dirty working tree, so the tree on disk is the
 * tree being pushed.
 *
 * FAILS CLOSED. No recorded fingerprint (a plan from before this was tracked),
 * or a tree that cannot be read, means the discharge is not honoured and the
 * gate asks for a proof — refusing a push that could have been allowed costs a
 * tool call, and allowing one that should not have been costs infrastructure.
 */
function planDescribesPushedTree(session: ReturnType<typeof scanSessionOf>): boolean {
  const recorded = session.lastPlanFingerprint;
  if (!recorded) return false;
  try {
    return workingTreeFingerprint(readWorkingTree(process.cwd())) === recorded;
  } catch {
    return false;
  }
}

/**
 * Refuse a behaviour-ALTERING third-party adoption the operator did not ask for.
 *
 * `refactor_source` narrows the Refactor task to one variant, and every variant
 * but `third-party` — `auto` included, which is what an unset input means — tells
 * the engine not to adopt a registry module at all, because doing so alters
 * behaviour by construction. Until now that was a directive in the prompt and
 * nothing else: a run pinned to `same-repo` that adopted a community module
 * still pushed, correctly labelled `proposed-unproven` and entirely outside what
 * the operator selected. The prompt describes the opt-in as required, so this is
 * the code that makes "required" true.
 *
 * Keyed on the b.4 markers rather than on the diff. `proposed_unproven` and the
 * reviewed-plan marker are exactly the two ways an adoption can land, both are
 * set by `terraform_emit_evidence`, and neither is set by any other flow — so a
 * relocation or an in-place normalisation never reaches the throw.
 *
 * No-op outside the two modes `refactor_source` applies to (Refactor and
 * RemediateAndRefactor), and no-op when the operator DID opt in. Update
 * Dependencies and Modernize Deprecated set the same markers for a behaviour-
 * affecting bump or migration they are told to make, and `refactor_source` does
 * not reach them — refusing there would block the proof those playbooks ask for.
 */
export function assertThirdPartyAdoptionOptIn(ctx: GuardrailContext): void {
  const mode = ctx.toolState.selectedMode;
  if (mode !== REFACTOR_MODE && mode !== REMEDIATE_AND_REFACTOR_MODE) return;
  const selected = ctx.payload.refactorSource;
  if (selected === "third-party") return;
  const session = scanSessionOf(ctx.toolState);
  if (!session.refactorProposedUnproven && !session.refactorReviewedPlan) return;
  throw new Error(
    "push blocked (refactor scope guardrail): this run recorded a THIRD-PARTY module adoption " +
      `(b.4), which alters behaviour by construction — but \`refactor_source\` is ` +
      `\`${selected ?? "auto"}\`, which does not permit one. Adopting a community module creates ` +
      "resources at the module's own defaults, so it is only ever done when an operator asks for " +
      "it. Either refactor against a module this repo or the org already owns (b.1/b.2/b.3) and " +
      "prove equivalence, or re-run with `refactor_source: third-party` if that adoption is what " +
      "was wanted.",
  );
}

export function assertRefactorProofExists(ctx: GuardrailContext): void {
  const mode = ctx.toolState.selectedMode;
  const combined = mode === REMEDIATE_AND_REFACTOR_MODE;
  if (mode !== REFACTOR_MODE && !combined) return;
  const session = scanSessionOf(ctx.toolState);
  const planDerived =
    session.refactorReviewedPlan || Boolean(session.lastPlanTotals && session.lastPlanPureMove);
  if (
    session.refactorEquivalence ||
    session.refactorProposedUnproven ||
    (planDerived && planDescribesPushedTree(session))
  )
    return;

  const changed = changedFilesSinceRunStart(ctx).filter(
    (f) => f.endsWith(".tf") || f.endsWith(".tofu") || f.endsWith(".tfvars"),
  );
  if (changed.length === 0) return;

  // The combined verb fires on the RELOCATION, not on the edit — see above.
  const relocated = combined ? addedMovedBlocks(ctx, changed) : [];
  if (combined && relocated.length === 0) return;

  const subject = combined
    ? `relocated ${relocated.length} resource address(es) — ${relocated
        .map((m) => `${m.from} → ${m.to}`)
        .join(", ")} — but recorded NO proof, so nothing establishes that the move is a move ` +
      "rather than a destroy and recreate"
    : `${changed.length} Terraform file(s) but recorded NO proof, so there is nothing to ` +
      "back the equivalence claim a refactor PR makes";

  throw new Error(
    `push blocked (refactor equivalence guardrail): this run changed ${subject}. ` +
      "Run the proof this refactor is:\n" +
      "  - a relocation or an in-place normalisation (b.1/b.2/b.3) → call " +
      "terraform_equivalence_check and reach `equivalent: true` before pushing;\n" +
      "  - a third-party module adoption (b.4) → equivalence is false by construction, so " +
      "call terraform_emit_evidence with `proposed_unproven: true` (and label + banner the PR) " +
      "before pushing, so the change asserts nothing about runtime — or, where read-only " +
      "credentials were supplied, run terraform_plan AND record the reviewed-plan outcome via " +
      "terraform_emit_evidence `reviewed_plan: true` before pushing.\n" +
      "A plan alone no longer discharges this gate unless it was PURELY `moved` operations " +
      "(refactor_safe: true) — a plan that adds, changes or destroys anything proves the " +
      "opposite of what a refactor claims — and it must describe the tree you are pushing: " +
      "if you edited after planning, plan again.\n" +
      `Changed:\n${changed.map((f) => `  - ${f}`).join("\n")}`,
  );
}

/**
 * Block a push whose `refactor` did not PROVE behaviour-equivalence. Acts on the
 * `terraform_equivalence_check` verdict recorded in tool state — most critically
 * an UNCOVERED `moved {}` block, which would silently destroy and recreate live
 * resources on apply (the single highest-risk refactor defect, a sin of
 * commission far worse than a missed finding). Like the destroy-block gate, it
 * engages only on evidence the proof tool actually produced: no equivalence check
 * recorded → nothing to act on → no-op (so a remediation, which never runs the
 * check, is unaffected). No-op outside a guarded mode. When the recorded verdict
 * is `equivalent: false`, the push is refused with the proof's own reasons —
 * with one narrow exception, an `unverifiable` whose only open question is a
 * repetition that changed level, which a pure-move plan of the same tree
 * discharges without upgrading the verdict. See the comment on that branch.
 *
 * In **Refactor** mode the absence of evidence is itself refused — see
 * {@link assertRefactorProofExists}, which runs first.
 */
export function assertRefactorEquivalence(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  assertRefactorProofExists(ctx);
  const session = scanSessionOf(ctx.toolState);
  const proof = session.refactorEquivalence;

  // A proof computed BLIND to a changed file is not a proof of that file.
  //
  // `readTreeAtRef` / `readWorkingTree` build the before/after states from
  // `.tf`/`.tfvars` only, while `DEFAULT_ALLOWED_PATHS` lets a guarded run write
  // `.tofu`. An edit confined to a `.tofu` is therefore invisible on BOTH sides:
  // the checker compares two trees that never contained it, finds them equal,
  // and reports `equivalent: true` for a tree whose behaviour may have changed.
  // That is the one thing an equivalence claim may never do.
  //
  // Refusing here rather than widening the readers is deliberate: on a
  // shadow-file repo `main.tf` and `main.tofu` declare the SAME addresses, so
  // feeding both into the comparison would introduce duplicate blocks and make
  // the move detection mean something new. Narrowing the CLAIM is safe;
  // widening the COMPARISON is a change to what equivalence means.
  if (proof?.equivalent) {
    const tofu = changedFilesSinceRunStart(ctx).filter((f) => f.endsWith(".tofu"));
    if (tofu.length > 0) {
      throw new Error(
        "push blocked (refactor equivalence guardrail): this run changed " +
          `${tofu.length} \`.tofu\` file(s), which terraform_equivalence_check does not read — ` +
          'so its "behaviour-preserving" result was reached without them and must not be ' +
          "presented as one. Revert the .tofu edits and refactor the .tf sources, or land this " +
          `as an unproven change rather than an equivalence claim:\n${tofu.map((f) => `  - ${f}`).join("\n")}`,
      );
    }
  }

  if (!proof || proof.equivalent) {
    if (proof?.equivalent)
      log.info("» refactor equivalence guardrail ok (behaviour-preserving proven)");
    return;
  }

  // The one `unverifiable` a plan can settle, and it is settled by the plan
  // rather than waved through.
  //
  // A repetition that moves onto the module call wrapping it keeps every instance
  // and re-addresses all of them. Where the collection is written out in the
  // configuration the static proof reads the keys and settles it outright; where
  // it is `local.buckets`, settling it means EVALUATING that expression, which
  // this proof does not do at any severity. Without this the correct refactor —
  // per-key `moved {}` blocks, every instance covered — was refused for being
  // correct in a way the keys-free floor cannot see, which is a worse failure
  // than the one the gate exists to prevent.
  //
  // The discharge is deliberately narrow. A pure-move plan is Terraform's own
  // answer to the exact question left open: it read the real state, matched every
  // instance through the `moved` blocks, and found nothing to create or destroy.
  // It stands in for THIS doubt only — `unsettled_only_keyed_relevel` is false
  // the moment anything else is unsettled, and an established violation never
  // reaches here. And it is bound to the pushed tree, for the same reason the
  // proof-exists gate binds its own plan discharge: a plan is evidence about the
  // tree it read, and the agent keeps editing afterwards.
  //
  // The VERDICT is not upgraded. The evidence bundle and the Cloud still say
  // `unverifiable`, because that is what a keys-free proof plus a plan
  // establishes — the push is allowed, the claim is not inflated.
  if (
    proof.verdict === "unverifiable" &&
    proof.unsettled_only_keyed_relevel === true &&
    session.lastPlanTotals &&
    session.lastPlanPureMove === true &&
    planDescribesPushedTree(session)
  ) {
    log.info(
      "» refactor equivalence guardrail ok (unverifiable: a repetition changed level over a " +
        "collection this proof does not evaluate, and a pure-move plan of this tree corroborates " +
        "the per-key `moved` blocks — the verdict stays `unverifiable`)",
    );
    return;
  }

  const uncovered =
    proof.uncovered_moves.length > 0
      ? `\nUNCOVERED moves (these would be DESTROYED and RECREATED on apply — add a \`moved {}\` block for each):\n` +
        proof.uncovered_moves.map((m) => `  - ${m.from} → ${m.to}`).join("\n")
      : "";
  throw new Error(
    `push blocked (refactor equivalence guardrail): terraform_equivalence_check could NOT prove this ` +
      `refactor preserves behaviour, so it must not reach a human as an equivalence claim. Resolve these and ` +
      `re-prove before pushing:\n` +
      proof.reasons.map((r) => `  - ${r}`).join("\n") +
      uncovered,
  );
}

/** maximum remediation PRs a single run may open (default 1). */
export function resolveMaxPrs(ctx: GuardrailContext): number {
  return ctx.payload.maxPrs ?? 1;
}

/**
 * Enforce the per-run PR cap before opening a remediation PR. Throws when the
 * cap is already reached so the agent stops at the configured number of scoped
 * PRs instead of fanning out.
 */
export function assertUnderPrCap(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  const cap = resolveMaxPrs(ctx);
  const opened = ctx.toolState.remediationPrsOpened ?? 0;
  if (opened >= cap) {
    throw new Error(
      `PR limit reached (Terraform-only guardrail): this run is configured to open at most ${cap} PR(s) and has already opened ${opened}. ` +
        `Stop here and report the remaining work for a future run.`,
    );
  }
}

/**
 * Refuse a guarded-mode PR whose head is not a commit this run pushed.
 *
 * Every content guardrail — the path allow-list, the secret scan, the rename
 * and equivalence gates — runs in `push_branch`, so a PR is only as safe as the
 * push behind it. A head this run never pushed went through none of them: a
 * branch another run (or a person) left on the remote, adopted after this
 * run's own push was rejected, opens a PR whose content nothing here checked,
 * under a body describing work it does not contain.
 */
export function assertHeadPushedThisRun(
  ctx: GuardrailContext,
  branch: string,
  headSha: string,
): void {
  if (!isGuardedMode(ctx)) return;
  const pushed = ctx.toolState.pushedHeads?.get(branch);
  if (pushed === headSha) return;
  throw new Error(
    `PR blocked (pushed-head guardrail): '${branch}' at ${headSha.slice(0, 12)} is not a commit this run pushed ` +
      (pushed
        ? `(it pushed ${pushed.slice(0, 12)} there) — commit and push_branch what you want proposed first.`
        : "— a PR may only present a commit that went through push_branch, where every guardrail runs. " +
          "If that branch belongs to another change, do not reuse it: put this run's change on a NEW branch name and push that."),
  );
}

/** record that a guarded-mode PR was opened (after create_pull_request succeeds). */
export function recordRemediationPrOpened(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  ctx.toolState.remediationPrsOpened = (ctx.toolState.remediationPrsOpened ?? 0) + 1;
}

/** max simultaneously-open remediation PRs before new ones are held back
 * (default 10; 0 disables the cap). Action-input only (see payload.ts). */
function resolvePrConcurrentLimit(ctx: GuardrailContext): number {
  return ctx.payload.prConcurrentLimit ?? 10;
}

/** max remediation PRs opened per rolling hour (default 0 = no hourly cap). */
function resolvePrHourlyLimit(ctx: GuardrailContext): number {
  return ctx.payload.prHourlyLimit ?? 0;
}

/**
 * Cross-run flood guard: cap how many remediation PRs may be simultaneously OPEN
 * (`prConcurrentLimit`) and how many may be CREATED per rolling hour
 * (`prHourlyLimit`). Unlike {@link assertUnderPrCap} — which counts only this
 * run's PRs from in-memory tool state — this queries GitHub for PRs across runs,
 * so a first scan on a messy repo (or a burst of push-triggered runs) can't bury
 * the maintainer under remediation PRs. Engages only in a guarded mode; a 0 limit
 * disables that check. Throws with an agent-actionable message, before creation.
 */
export async function assertUnderOpenPrCaps(ctx: OpenPrCapContext): Promise<void> {
  if (!isGuardedMode(ctx)) return;
  const concurrentLimit = resolvePrConcurrentLimit(ctx);
  const hourlyLimit = resolvePrHourlyLimit(ctx);
  if (concurrentLimit <= 0 && hourlyLimit <= 0) return;

  const owner = ctx.repo.owner;
  const repo = ctx.repo.name;

  // Concurrency: count currently-open remediation PRs (`remediate/<id>`, incl.
  // `remediate/batch-*`). groupIdFromBranch is non-null exactly for those.
  if (concurrentLimit > 0) {
    const open = await ctx.octokit.paginate(ctx.octokit.rest.pulls.list, {
      owner,
      repo,
      state: "open",
      per_page: 100,
    });
    const openRemediation = open.filter((pr) => groupIdFromBranch(pr.head.ref) !== null);
    if (openRemediation.length >= concurrentLimit) {
      throw new Error(
        `Open remediation PR cap reached (Terraform-only guardrail): ${openRemediation.length} ${PRODUCT_NAME} ` +
          `remediation PR(s) are already open and the cap is ${concurrentLimit}. Don't open another — stop here ` +
          `and report the remaining work so it lands once existing PRs are merged or closed (or raise ` +
          `\`pr_concurrent_limit\`).`,
      );
    }
  }

  // Hourly: count remediation PRs CREATED in the last rolling hour (any state — a
  // PR merged or closed within the hour still counts toward creation velocity).
  // The 100 most-recently-created PRs cover an hour in any realistic repo.
  if (hourlyLimit > 0) {
    const cutoffMs = Date.now() - 60 * 60 * 1000;
    const recent = await ctx.octokit.rest.pulls.list({
      owner,
      repo,
      state: "all",
      sort: "created",
      direction: "desc",
      per_page: 100,
    });
    const recentRemediation = recent.data.filter(
      (pr) =>
        groupIdFromBranch(pr.head.ref) !== null && new Date(pr.created_at).getTime() >= cutoffMs,
    );
    if (recentRemediation.length >= hourlyLimit) {
      throw new Error(
        `Hourly remediation PR cap reached (Terraform-only guardrail): ${recentRemediation.length} remediation ` +
          `PR(s) were opened in the last hour and the cap is ${hourlyLimit}. Stop here and report the remaining ` +
          `work for a later run (or raise \`pr_hourly_limit\`).`,
      );
    }
  }
}

/** the head branches this engine opens its own PRs from. */
const ENGINE_PR_BRANCH = /^(?:remediate\/|remediate-refactor\/|infraweaver\/)/;

/** the modes that cut a fresh branch, and so a fresh PR, for each change.
 *  Remediate is not one: its branch is named by the concern group, so a re-run
 *  for the same group updates the same PR. */
const BRANCH_PER_CHANGE_MODES: ReadonlySet<string> = new Set([
  REFACTOR_MODE,
  REMEDIATE_AND_REFACTOR_MODE,
  UPDATE_DEPENDENCIES_MODE,
  MODERNIZE_DEPRECATED_MODE,
  COST_OPTIMIZATION_MODE,
]);

/** whether a mode names a fresh branch for every change, so that a remote
 *  branch of the same name which this run did not push is another change. */
export function isBranchPerChangeMode(mode: string | undefined): boolean {
  return mode !== undefined && BRANCH_PER_CHANGE_MODES.has(mode);
}

/** how many open PRs a new one is compared with — bounds the API calls. */
const MAX_OPEN_PRS_COMPARED = 30;

/**
 * Refuse to open a PR for a change to files an open PR of this engine already
 * changes against the same base.
 *
 * Checked when the PR is opened, because that is where a duplicate comes into
 * being and where the GitHub API is reachable — the push tools deliberately
 * shell out without it. The pushed branch is left for the agent to delete.
 *
 * Every run of a branch-per-change mode names its own branch, so nothing else
 * notices that a scheduled run is re-proposing what last week's run proposed
 * and nobody has reviewed yet: each run opened another PR over the same code,
 * duplicating the review and conflicting with the first on merge. Overlapping
 * FILES is the test rather than an identical diff: two open PRs editing one
 * file from one base conflict whatever they say, and a run that finds its
 * files taken can still pick work elsewhere.
 *
 * Fails open on an API error — this guards review noise, not infrastructure,
 * and a GitHub hiccup must not throw away a proven change.
 */
export async function assertNotAlreadyProposed(
  ctx: OpenPrCapContext,
  opts: { branch: string; base: string; changed: readonly string[] },
): Promise<void> {
  if (!isBranchPerChangeMode(ctx.toolState.selectedMode)) return;
  const changed = new Set(opts.changed);
  if (changed.size === 0) return;
  const owner = ctx.repo.owner;
  const repo = ctx.repo.name;
  try {
    const open = await ctx.octokit.paginate(ctx.octokit.rest.pulls.list, {
      owner,
      repo,
      state: "open",
      base: opts.base,
      per_page: 100,
    });
    const engine = open.filter(
      (pr) => ENGINE_PR_BRANCH.test(pr.head.ref) && pr.head.ref !== opts.branch,
    );
    if (engine.length > MAX_OPEN_PRS_COMPARED) {
      log.warning(
        `open PR guardrail: ${engine.length} open ${PRODUCT_NAME} PRs against \`${opts.base}\`; ` +
          `only the newest ${MAX_OPEN_PRS_COMPARED} are compared for overlapping files`,
      );
    }
    const ours = engine.slice(0, MAX_OPEN_PRS_COMPARED);
    for (const pr of ours) {
      const files = await ctx.octokit.paginate(ctx.octokit.rest.pulls.listFiles, {
        owner,
        repo,
        pull_number: pr.number,
        per_page: 100,
      });
      const shared = files.map((f) => f.filename).filter((f) => changed.has(f));
      if (shared.length === 0) continue;
      throw new OpenPrOverlapError(
        `PR blocked (open PR guardrail): #${pr.number} (\`${pr.head.ref}\`) is already open against ` +
          `\`${opts.base}\` and changes ${shared.join(", ")}. A second PR over the same code duplicates ` +
          `that review and conflicts with it on merge. Do not retry under another branch name: delete the ` +
          `branch you pushed (\`delete_branch\`), stop, and report that #${pr.number} is waiting for ` +
          "review — a run after it is merged or closed picks the work up again.",
      );
    }
  } catch (err) {
    if (err instanceof OpenPrOverlapError) throw err;
    log.warning(`» open PR guardrail skipped — could not list open PRs: ${errorMessage(err)}`);
  }
}

class OpenPrOverlapError extends Error {}
