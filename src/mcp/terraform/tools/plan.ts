import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { errorMessage } from "@arkwarden/core/errors";
import { type } from "arktype";
import { isGuardedModeName, runMode } from "#app/mcp/guardrails";
import type { LocalToolContext } from "#app/mcp/localContext";
import { assertNoOutsiderText } from "#app/mcp/outsiderGuard";
import { execute, skipResult, tool, toolOk } from "#app/mcp/shared";
import { redactForModel } from "#app/mcp/terraform/egressRedaction";
import { initUpgradeFor } from "#app/mcp/terraform/initUpgrade";
import {
  bundleBindingProblem,
  bundleRootFacts,
  parsePlanBundle,
} from "#app/mcp/terraform/planBundle";
import { judgePlans } from "#app/mcp/terraform/planJudgement";
import { analysePlanPairs, type PairAnalysis } from "#app/mcp/terraform/planPairs";
import {
  planTreeFingerprint,
  readWorkingTree,
  workingTreeFingerprint,
} from "#app/mcp/terraform/refactor/workspace";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { settledFingerprint } from "#app/mcp/terraform/treeFingerprint";
import {
  comparePlanStability,
  isPureMovePlan,
  noteModulesFetched,
  notRunReason,
  type PlanSummary,
  parseTerraformPlanFile,
  parseTerraformPlanJson,
  type RootPlan,
  resolveModuleCredentialEnv,
  resolveRoots,
  run,
  runTfAsync,
  untrustedTreeReason,
} from "#app/scan/index";
import { log } from "#app/utils/cli";
import { FEDERATION_ENV_NAMES } from "#app/utils/federationEnvNames";
import { actionEnv, readRawEnv, runnerEnv } from "#app/utils/processEnv";

const PLAN_JSON_ARGS = ["plan", "-input=false", "-no-color", "-lock=false", "-json"];

/** distinguishes the saved plans of a multi-root run within one process. */
let planFileSeq = 0;

interface RootPlanOutcome {
  ran: boolean;
  skipReason?: string | undefined;
  summary?: PlanSummary | undefined;
  stable?: boolean | undefined;
  stabilityReason?: string | undefined;
  planText?: string | undefined;
  /** the create/delete pairing this root's plan implies — addresses and
   * attribute NAMES only (see [[capturePlanPairs]]). Absent when the saved plan
   * could not be read back. */
  pairs?: PairAnalysis | undefined;
  /** the saved plan as `terraform show -json`, RAW (unredacted, values and all). Only
   * set when the caller asked for it; absent when the saved plan could not be read back.
   * The one consumer ([[planBundle]]) redacts it before anything is written. */
  planJson?: string | undefined;
}

/**
 * Read the saved plan back as `terraform show -json` and derive the move set it
 * implies.
 *
 * WHY THE SECOND READ. The plan the tool runs is the `-json` EVENT STREAM, which
 * carries counts and addresses but no attribute values — and pairing a delete
 * with the create that replaces it is a comparison OF values. The saved plan
 * file has them, so `-out` costs nothing extra (same plan) and one `show`
 * recovers the shape [[analysePlanPairs]] needs.
 *
 * PER ROOT, NEVER MERGED BEFORE PAIRING. Two roots are two state files: an
 * attribute-identical delete in `env/dev` and create in `env/prod` are not a
 * relocation, and pairing across a merged change list would invent one. The
 * caller concatenates the per-root results after each has been paired alone.
 *
 * WHAT SURVIVES. Only the `PairAnalysis` — addresses, attribute NAMES that could
 * not be compared, counts. The plan file itself is deleted immediately and its
 * values are never stored, which is what keeps the b.4 promise that a supplied
 * credential and the plan's detail are consumed at runtime. The one exception is a
 * caller that asks for the document itself (`keepPlanJson`, the plan-bundle job,
 * which holds the credentials by design): the plan file is still deleted at once,
 * and that caller redacts the text before it writes anything.
 *
 * BEST EFFORT. A failed `show`, an unreadable file or malformed JSON (the parser
 * throws on that deliberately) yields no pairs, and the proof degrades to the
 * keys-free floor it always had.
 */
async function capturePlanPairs(
  absDir: string,
  planFile: string,
  creds: Record<string, string>,
): Promise<{ pairs: PairAnalysis | undefined; json: string | undefined }> {
  try {
    const shown = await runTfAsync(["show", "-json", planFile], absDir, creds);
    if (shown.status !== 0 || !shown.stdout.trim()) return { pairs: undefined, json: undefined };
    const json = shown.stdout;
    try {
      return { pairs: analysePlanPairs(parseTerraformPlanFile(json).resourceChanges), json };
    } catch {
      return { pairs: undefined, json };
    }
  } catch {
    return { pairs: undefined, json: undefined };
  } finally {
    // the saved plan holds attribute VALUES — never leave it on the runner.
    rmSync(planFile, { force: true });
  }
}

/** init + plan (+ a stability re-plan; the readable plan is the saved plan rendered) in a SINGLE root.
 * Used by terraform_plan once per discovered root. */
export async function planOneRoot(
  absDir: string,
  creds: Record<string, string>,
  tmpdir?: string,
  upgradeInit = false,
  keepPlanJson = false,
): Promise<RootPlanOutcome> {
  // `terraform` when installed, else `tofu` (identical plan CLI, resolved by
  // runTfAsync) — an OpenTofu-only runner keeps the plan gate instead of skipping it.
  // UpdateDependencies plans a tree whose constraints it just edited: `-upgrade` makes the init
  // install the versions the edit asks for rather than the ones the lock file holds
  const init = await runTfAsync(
    ["init", "-input=false", "-no-color", ...(upgradeInit ? ["-upgrade"] : [])],
    absDir,
    creds,
  );
  if (init.missing) return { ran: false, skipReason: "terraform (or tofu) not installed" };
  noteModulesFetched(absDir);
  if (init.status !== 0) {
    return {
      ran: false,
      skipReason: `terraform init failed: ${init.stderr.trim().slice(0, 200) || "unknown error"}`,
    };
  }
  // `-out` on the FIRST plan: same run, saved so the pairing below can read the
  // attribute values the `-json` event stream does not carry. It goes to the
  // run's TMPDIR, never into the repository — the file holds attribute values,
  // and a stray one left by a crash would land in the customer's diff. Absent a
  // tmpdir (a caller that did not supply one) the pairing is simply skipped.
  const planFile = tmpdir ? join(tmpdir, `plan-${process.pid}-${planFileSeq++}.tfplan`) : undefined;
  const plan = await runTfAsync(
    planFile ? [...PLAN_JSON_ARGS, `-out=${planFile}`] : PLAN_JSON_ARGS,
    absDir,
    creds,
  );
  if (plan.status !== 0) {
    if (planFile) rmSync(planFile, { force: true });
    return {
      ran: false,
      skipReason: `terraform plan failed: ${plan.stderr.trim().slice(0, 200) || "unknown error"}`,
    };
  }
  const summary = parseTerraformPlanJson(plan.stdout);
  const hasChanges =
    summary.add + summary.change + summary.destroy > 0 || summary.changed.length > 0;

  // The human-readable plan for the PR <details> block is the SAVED plan
  // rendered, not a third plan: each plan refreshes state against the cloud, and
  // a separate run could also differ from the one analysed. It has to be read
  // before capturePlanPairs, which deletes the file.
  let planText: string | undefined;
  if (planFile && hasChanges) {
    const shown = await runTfAsync(["show", "-no-color", planFile], absDir, creds);
    if (shown.status === 0 && shown.stdout.trim()) planText = shown.stdout.trim().slice(0, 12_000);
  }
  const captured = planFile ? await capturePlanPairs(absDir, planFile, creds) : undefined;
  const pairs = captured?.pairs;

  // stability: re-plan once and compare (only when there's a change).
  let stable = true;
  let stabilityReason: string | undefined;
  if (hasChanges) {
    const plan2 = await runTfAsync(PLAN_JSON_ARGS, absDir, creds);
    if (plan2.status === 0) {
      const s = comparePlanStability(summary, parseTerraformPlanJson(plan2.stdout));
      stable = s.stable;
      stabilityReason = s.reason;
    }
  }
  // no saved plan to render (no tmpdir was supplied): fall back to a text plan run.
  if (hasChanges && planText === undefined && !planFile) {
    const readable = await runTfAsync(
      ["plan", "-input=false", "-no-color", "-lock=false"],
      absDir,
      creds,
    );
    if (readable.status === 0 && readable.stdout.trim())
      planText = readable.stdout.trim().slice(0, 12_000);
  }
  return {
    ran: true,
    summary,
    stable,
    stabilityReason,
    planText,
    pairs,
    ...(keepPlanJson ? { planJson: captured?.json } : {}),
  };
}

// env vars that signal a cloud provider credential is present — terraform plan
// needs live provider/backend access, so we only attempt it when one is set.
const CLOUD_CRED_SIGNALS = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_PROFILE",
  "AWS_ROLE_ARN",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "ARM_CLIENT_ID",
  "ARM_USE_OIDC",
  "AZURE_CLIENT_ID",
  "GOOGLE_CREDENTIALS",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_OAUTH_ACCESS_TOKEN",
] as const;

function hasCloudCredentials(): boolean {
  return CLOUD_CRED_SIGNALS.some((k) => !!readRawEnv(k));
}

// env vars terraform/providers legitimately consume, re-admitted past the
// secret-stripping `run()` env for the plan invocation. ArkWarden is BYOK
// across providers (Anthropic / OpenAI / Google Gemini / …), so NONE of those
// LLM keys may leak into the terraform subprocess. PREFIXES are only ones that
// can't collide with a provider key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
// `GEMINI_API_KEY` carry no cloud prefix; the bare `GOOGLE_` prefix is
// deliberately NOT used — it would re-admit `GOOGLE_GENERATIVE_AI_API_KEY`).
// GCP creds are matched by exact NAME / the safe `GOOGLE_CLOUD_` prefix instead.
const CLOUD_CRED_PREFIXES = [
  "AWS_",
  "ARM_",
  "AZURE_",
  "GCLOUD_",
  "GOOGLE_CLOUD_",
  "TF_VAR_",
  "TF_TOKEN_",
  "TF_CLI_",
];
const CLOUD_CRED_NAMES = new Set([
  "GOOGLE_CREDENTIALS",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_KEYFILE_JSON",
  "GOOGLE_OAUTH_ACCESS_TOKEN",
  "GOOGLE_PROJECT",
  "GOOGLE_REGION",
  "GOOGLE_ZONE",
  "GOOGLE_IMPERSONATE_SERVICE_ACCOUNT",
]);

// LLM/model-provider credentials that collide with a cloud PREFIX above and so
// must be explicitly denied — otherwise a BYOK key would leak into the terraform
// subprocess. `AWS_BEARER_TOKEN_BEDROCK` (Amazon Bedrock) matches `AWS_`;
// `AZURE_OPENAI_*` matches `AZURE_`. NB `AWS_REGION` (also a Bedrock env var) is
// a legitimate cloud/terraform setting and is intentionally NOT denied. Keep in
// sync with the provider `envVars` in @arkwarden/models/catalog.
// The Anthropic federation variables (the token file and the rule/organisation it is
// exchanged under) match no prefix today; they are named so a prefix added later cannot
// carry the job's Anthropic identity into a terraform child.
const LLM_CRED_DENY = new Set([
  "AWS_BEARER_TOKEN_BEDROCK",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_ENDPOINT",
  ...FEDERATION_ENV_NAMES,
]);

/** `only`, when given, narrows the result to those exact names; it never adds one. */
export function collectCloudCredentials(only?: ReadonlySet<string>): Record<string, string> {
  const env: Record<string, string> = {};
  // env-direct: filters the whole inherited environment down to the cloud credentials the plan child needs
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (only && !only.has(k)) continue;
    if (LLM_CRED_DENY.has(k)) continue; // never leak a model-provider key, even if it matches a cloud prefix
    if (CLOUD_CRED_PREFIXES.some((p) => k.startsWith(p)) || CLOUD_CRED_NAMES.has(k)) env[k] = v;
  }
  return env;
}

const TerraformPlanParams = type({});

export interface PlanRunners {
  /** `tmpdir` is where the saved plan file goes — outside the repository,
   *  because it holds attribute values. */
  planOneRoot: (
    absDir: string,
    creds: Record<string, string>,
    tmpdir?: string,
    upgradeInit?: boolean,
  ) => Promise<RootPlanOutcome>;
  hasCloudCredentials: () => boolean;
}

const realRunners: PlanRunners = { planOneRoot, hasCloudCredentials };

export async function runPlan(ctx: LocalToolContext, runners: PlanRunners = realRunners) {
  const cwd = ctx.payload.cwd ?? process.cwd();
  // plan runs what the agent wrote, with the cloud credentials, and its output goes back to the
  // model: once the run has read text from somebody without write access that text may be
  // steering the code it just wrote, so the way plan is refused is the way an outward write is
  assertNoOutsiderText(
    ctx.toolState,
    "terraform_plan",
    "`terraform plan` runs the workspace's code with this run's cloud credentials and shows the " +
      "model what it printed; it does not run for the rest of this run. The push-time destroy gate " +
      "still reads the diff. Ask a maintainer to start a new run if a plan is needed.",
  );
  // plan loads the tree's providers and evaluates its data sources (`external`
  // runs any program), with every cloud credential in its environment: never on
  // a tree the engine does not trust. Checked before the credentials, so the
  // skip says why rather than "no credentials".
  if (untrustedTreeReason() !== undefined) {
    return skipResult("untrusted_tree", notRunReason("`terraform plan`"));
  }
  if (!runners.hasCloudCredentials()) {
    return skipResult(
      "no_cloud_credentials",
      "no cloud credentials detected — terraform plan needs provider/backend access; skipped (add AWS/Azure/GCP creds or an OIDC role to enable it)",
    );
  }
  // fold the optional module credentials into the plan env so `terraform init`
  // can resolve a private cross-repo `git::` module (GIT_CONFIG_*) or a private
  // registry module (TF_TOKEN_<host>). Neither key namespace collides with the
  // cloud creds; the operator-supplied registry token is added here because
  // collectCloudCredentials() only sees a TF_TOKEN_* that's already in the env.
  const creds = {
    ...collectCloudCredentials(),
    ...(resolveModuleCredentialEnv(ctx.payload, {
      sshKeyDir: ctx.tmpdir,
    }) ?? {}),
  };

  // multi-root: plan EACH root (e.g. terraform/ + terraform/core/) and
  // aggregate. resolveRoots falls back to [cwd] for a single-root repo, so
  // behaviour there is identical to before.
  const roots = resolveRoots(cwd);
  // one root at a time: each init writes its root's `.terraform`, and the
  // providers they download share the same plugin directories.
  const perRoot: { dir: string; outcome: RootPlanOutcome }[] = [];
  // what the tree was before the first root read it: an edit made while terraform runs must not
  // be recorded as planned
  const before = { fingerprint: planTreeFingerprint(cwd), commit: cleanHeadCommit(cwd) };
  const pairingBefore = workingTreeFingerprint(readWorkingTree(cwd));
  for (const r of roots) {
    perRoot.push({
      dir: r.relDir || ".",
      outcome: await runners.planOneRoot(r.absDir, creds, ctx.tmpdir, initUpgradeFor(ctx)),
    });
  }
  const commit = cleanHeadCommit(cwd);
  return reportPlan(ctx, cwd, perRoot, {
    source: "executed",
    commit: commit === before.commit ? commit : undefined,
    fingerprint: before.fingerprint,
    pairing: pairingBefore,
  });
}

/**
 * Everything that follows a plan: the per-root outcomes are aggregated, judged
 * ([[judgePlans]]), RECORDED in the run's session for the push-time and proof gates,
 * and turned into the tool's answer. The one path for both sources of a plan — one
 * run here ("executed") and one a credentials job handed over ("bundle") — so the
 * session and the answer are the same whichever it was.
 */
/**
 * A gitignored path Terraform reads: configuration, variable files, the lock file and the
 * modules `init` fetched. Ignored files are invisible to a plain `git status`, yet they feed a
 * plan values no commit holds (`*.tfvars`, `*.auto.tfvars`, `*_override.tf`, `.terraform/modules`).
 * Provider binaries and other `init` artefacts do not count.
 */
const IGNORED_TERRAFORM_INPUT =
  /(?:^|\/)(?:[^/]+\.(?:tf|tf\.json|tfvars|tfvars\.json)|\.terraform\.lock\.hcl)$|(?:^|\/)\.terraform\/modules\//;

/** HEAD when the working tree is exactly that commit; undefined when anything differs or git cannot say. */
function cleanHeadCommit(cwd: string): string | undefined {
  const status = run(
    "git",
    ["status", "--porcelain", "--ignored", "--untracked-files=all", "-z"],
    cwd,
  );
  if (status.status !== 0) return undefined;
  for (const entry of status.stdout.split("\0")) {
    if (entry === "") continue;
    // an ignored path is `!! path`; anything else listed is a change or an untracked file
    if (!entry.startsWith("!! ") || IGNORED_TERRAFORM_INPUT.test(entry.slice(3))) return undefined;
  }
  const head = run("git", ["rev-parse", "HEAD"], cwd);
  const sha = head.stdout.trim();
  return head.status === 0 && sha ? sha : undefined;
}

async function reportPlan(
  ctx: LocalToolContext,
  cwd: string,
  perRoot: { dir: string; outcome: RootPlanOutcome }[],
  /** `fingerprint` and `pairing` are of the tree as it was BEFORE the plan read it. */
  planned: {
    source: "executed" | "bundle";
    commit: string | undefined;
    fingerprint: string;
    pairing: string;
  },
) {
  const { source, commit } = planned;
  const ran = perRoot.filter((p) => p.outcome.ran);
  if (ran.length === 0) {
    // every root skipped — surface the first reason (e.g. not installed / init failed).
    const reason = perRoot[0]?.outcome.skipReason ?? "no terraform root could be planned";
    const code = reason.includes("not installed")
      ? "terraform_not_installed"
      : reason.includes("init failed")
        ? "terraform_init_failed"
        : "terraform_plan_failed";
    return skipResult(code, `terraform plan skipped — ${reason}`);
  }

  const rootPlans: RootPlan[] = ran.map((p) => ({
    dir: p.dir,
    summary: p.outcome.summary!,
    stable: p.outcome.stable!,
  }));
  const allowReplace = ctx.payload.allowReplace ?? [];
  const { agg, classified, blastRadius, blockedDestructive, escalationReasons } = judgePlans(
    rootPlans,
    allowReplace,
  );
  // record the UNION across roots so the push-time destroy-block guardrail
  // blocks if ANY root would destroy/replace a stateful resource.
  const session = scanSessionOf(ctx.toolState);
  session.plannedDestroy = {
    stateful: classified.stateful,
    ephemeral: classified.ephemeral,
  };
  // Blast-radius pre-flight: surface, at PLAN time, which stateful
  // destroy/replaces are NOT covered by the operator's `allow_replace` —
  // i.e. what the push-time destroy guardrail (assertNoBlockedDestroy) would
  // block. A committing mode can then abandon BEFORE the wasted commit/push
  // round-trip rather than discovering the block at push. `push_will_block`
  // is the same predicate the guardrail uses (guarded mode + uncovered
  // stateful destroy); read-only modes never push, so it is false there.
  const pushWillBlock = isGuardedModeName(runMode(ctx)) && blockedDestructive.length > 0;
  // record the blast tier + idempotency for the confidence label.
  session.lastBlastTier = blastRadius.tier;
  session.lastIdempotent = agg.idempotent;
  // raw totals, for the upgrade evidence statement — the signed bundle
  // has to say what the plan SHOWED, not merely that one ran.
  session.lastPlanTotals = {
    to_add: agg.add,
    to_change: agg.change,
    to_destroy: agg.destroy,
    destructive: agg.destructive.length,
  };
  // the pure-move VERDICT, not just the totals. The refactor proof gate
  // accepts a recorded plan in place of the equivalence check ONLY when the
  // plan was purely `moved` operations — a plan that adds, changes or
  // destroys anything proves the opposite of what that gate exists to
  // establish, and until this was recorded (2026-08-28) any plan at all
  // discharged it.
  session.lastPlanPureMove = isPureMovePlan(agg);
  // the tree this plan SAW. Recorded whether or not the plan could be read back
  // for pairing, because the refactor proof gate needs it for a plan that was
  // never paired at all — the agent edits after planning, and a verdict about an
  // earlier tree is not a verdict about the one being pushed.
  const planFingerprint = settledFingerprint(
    planned.pairing,
    workingTreeFingerprint(readWorkingTree(cwd)),
  );
  // wider than the pairing's fingerprint below: it also covers `.tofu` and
  // variable files, which the plan read too
  session.lastPlanFingerprint = settledFingerprint(planned.fingerprint, planTreeFingerprint(cwd));
  // a new plan is not the one that was reviewed: the reviewed-plan claim must be recorded again for it
  session.refactorReviewedPlanFingerprint = undefined;
  // which roots this plan covered, so the push-time destroy gate reads the git
  // diff for the ones it did not (skipped, or not discovered at all)
  session.lastPlanRoots = {
    planned: ran.map((p) => p.dir),
    all: perRoot.map((p) => p.dir),
  };
  // the create/delete pairing this plan implies, per root and concatenated —
  // the corroboration terraform_equivalence_check folds into its verdict.
  //
  // EVERY root that planned must have paired. A partial capture (root A read
  // back, root B's `show` failed) would concatenate into a pairing that looks
  // whole, and the equivalence check would then record `plan_corroborated` — a
  // claim that a real plan of this tree agreed — while half the plan was never
  // examined. Best-effort means degrading to the keys-free floor, not narrowing
  // what the corroboration covers without saying so.
  const pairsPerRoot = ran.map((p) => p.outcome.pairs);
  const paired = pairsPerRoot.filter((p) => p !== undefined);
  if (paired.length > 0 && paired.length === pairsPerRoot.length) {
    session.lastPlanPairs = {
      fingerprint: planFingerprint,
      pairs: {
        moves: paired.flatMap((p) => p.moves),
        ambiguous: paired.flatMap((p) => p.ambiguous),
        unmatchedCreates: paired.flatMap((p) => p.unmatchedCreates),
        unmatchedDeletes: paired.flatMap((p) => p.unmatchedDeletes),
      },
    };
  } else {
    // a plan that could not be read back — or could be read back for only some
    // of its roots — must not leave an EARLIER plan's pairing standing as if it
    // described this one.
    delete session.lastPlanPairs;
  }
  // Ordering is what makes this plan proof OF the upgrade rather than merely
  // contemporaneous with it: a plan produced before terraform_provider_upgrade
  // ran describes the pre-migration configuration and proves nothing about it.
  session.planFollowedUpgradeDetection = session.upgradeIntent !== undefined;
  // where this plan came from: a plan handed over by a credentials job cannot be re-run in this
  // job, so once the tree moves on from it the push-time destroy gate reads the git diff instead
  session.lastPlanFromBundle = source === "bundle";
  if (commit === undefined) delete session.lastPlanCommit;
  else session.lastPlanCommit = commit;

  // per-root human-readable plans, headed by root, for the PR <details>.
  const planTextParts = ran
    .filter((p) => p.outcome.planText)
    .map((p) =>
      ran.length > 1 ? `### Root: ${p.dir}\n${p.outcome.planText}` : p.outcome.planText,
    );
  // scrubbed BEFORE the cut, so a secret is never left half-visible at the edge; the text goes to
  // the model, and plan code (a `data "external"`, a provider) can put an env value in an attribute
  const planText = planTextParts.length
    ? redactForModel(planTextParts.join("\n\n")).slice(0, 20_000)
    : undefined;
  const idempotencyWarning = ran.find((p) => !p.outcome.stable)?.outcome.stabilityReason;

  // deterministic escalation to human review (the reasons come from judgePlans).
  // sticky: a later clean plan of an edited tree does not clear what an earlier one found
  session.escalation = {
    ...session.escalation,
    plan: [...new Set([...(session.escalation?.plan ?? []), ...escalationReasons])],
  };

  log.info(
    `» terraform_plan: +${agg.add} ~${agg.change} -${agg.destroy} across ${ran.length} root(s) ` +
      `[blast: ${blastRadius.tier}, ${blastRadius.resourceCount} res / ${blastRadius.modules.length} mod]` +
      (agg.hasDestroyOrReplace
        ? ` (DESTRUCTIVE: ${agg.destructive.length}, stateful: ${classified.stateful.length})`
        : "") +
      (agg.idempotent ? "" : " ⚠ UNSTABLE (non-deterministic plan)") +
      (escalationReasons.length ? " ⚠ needs-human" : ""),
  );
  return toolOk({
    ran: true,
    roots_planned: ran.map((p) => p.dir),
    to_add: agg.add,
    to_change: agg.change,
    to_destroy: agg.destroy,
    has_destroy_or_replace: agg.hasDestroyOrReplace,
    destructive: agg.destructive,
    // data-bearing resources that would be lost — these block the push
    // unless allowed via `allow_replace`.
    stateful_destructive: classified.stateful,
    // blast-radius pre-flight: the stateful destroy/replaces NOT covered by
    // `allow_replace` (what the push-time guardrail would block), and whether
    // a push in this mode would actually be blocked — so a committing mode can
    // abandon before the wasted commit/push instead of failing at push.
    ...(blockedDestructive.length ? { blocked_destructive: blockedDestructive } : {}),
    push_will_block: pushWillBlock,
    // how much this fix touches; `high` should force human review.
    blast_radius: blastRadius,
    // false when any root's second plan disagreed (perpetual-diff smell).
    idempotent: agg.idempotent,
    idempotency_warning: idempotencyWarning,
    // state-only moves and the modularization no-op gate.
    moved_count: agg.moved.length,
    ...(agg.moved.length ? { moved: agg.moved.slice(0, 50) } : {}),
    // what the plan would create/update/delete, by address (capped): terraform_fold_for_each
    // reads it to tell which folded group a non-move belongs to.
    ...(agg.changed.length ? { changed: agg.changed.slice(0, 200) } : {}),
    refactor_safe: isPureMovePlan(agg),
    // deterministic escalation to human review.
    needs_human: escalationReasons.length > 0,
    ...(escalationReasons.length ? { needs_human_reasons: escalationReasons } : {}),
    // full human-readable plan(s) for a collapsed <details> block.
    ...(planText ? { plan_text: planText } : {}),
    // roots where plan couldn't run (no backend creds for that root, etc.).
    ...(perRoot.some((p) => !p.outcome.ran)
      ? {
          roots_skipped: perRoot
            .filter((p) => !p.outcome.ran)
            .map((p) => ({ dir: p.dir, reason: p.outcome.skipReason })),
        }
      : {}),
  });
}

/** The largest bundle read: it is parsed whole, so one far beyond this is a hole, not a bundle. */
const MAX_BUNDLE_BYTES = 256 * 1024 * 1024;

/** the answer when no plan can be had in this job; one code, whatever the reason. */
function planInCredentialsJob(why: string) {
  return skipResult(
    "plan_in_credentials_job",
    "terraform_plan did not run terraform: in an Action run the plan is taken by a separate job that " +
      "holds the cloud role (`plan-bundle`) and judged by a `plan-verdict` job, so this job holds no cloud " +
      `credentials and plans nothing. ${why} The push-time destroy gate reads the git diff instead, and a ` +
      "pull request opened from a run with no plan of its tree is a draft until the verdict job passes. " +
      "Do not call terraform_plan again.",
  );
}

/**
 * `terraform_plan` in an Action run. It NEVER executes terraform, whatever credentials
 * are in the environment: a plan needs a cloud role, and the agent job must not hold one.
 *
 * What it can do is read the plan another job took. When the workflow supplied a plan
 * bundle (`$ARKWARDEN_PLAN_BUNDLE_PATH`, written by `plan-bundle` in the credentials
 * job) AND the bundle was taken of this very checkout (same commit, same tree
 * fingerprint), it fills the same session fields a plan run here would and returns the
 * same answer, without `plan_text` (the bundle carries redacted structure, not the
 * rendered plan). Otherwise it skips with `plan_in_credentials_job` and records nothing:
 * a bundle of other code says nothing about this code, and an earlier plan's facts are
 * left as they were.
 *
 * No outsider-text or untrusted-tree refusal applies: nothing from the tree is executed
 * and nothing is read from it but the files the fingerprint covers.
 */
async function runPlanFromBundle(ctx: LocalToolContext) {
  const cwd = ctx.payload.cwd ?? process.cwd();
  const configured = actionEnv.ARKWARDEN_PLAN_BUNDLE_PATH;
  if (!configured) return planInCredentialsJob("No plan bundle was supplied to this job.");
  let bundle: ReturnType<typeof parsePlanBundle>;
  try {
    bundle = parsePlanBundle(readAuthenticatedBundle(ctx, cwd, configured));
  } catch (error) {
    // the kind of problem only: a parser message can quote the document
    const why =
      error instanceof SyntaxError ? "the plan bundle is not valid JSON" : errorMessage(error);
    return planInCredentialsJob(`The plan bundle could not be used (${why}).`);
  }
  const head = run("git", ["rev-parse", "HEAD"], cwd);
  const binding = bundleBindingProblem(bundle, {
    sha: head.status === 0 && head.stdout.trim() ? head.stdout.trim() : undefined,
    fingerprint: planTreeFingerprint(cwd),
  });
  if (binding !== undefined)
    return planInCredentialsJob(`The plan bundle does not apply: ${binding}.`);

  const perRoot: { dir: string; outcome: RootPlanOutcome }[] = bundle.roots.map((root) => ({
    dir: root.dir,
    outcome: { ran: true, ...bundleRootFacts(root) },
  }));
  // a root the working tree has and the bundle does not is a root nobody planned: say so, so the
  // push-time gate reads the git diff for it
  for (const r of resolveRoots(cwd)) {
    const dir = r.relDir || ".";
    if (!perRoot.some((p) => p.dir === dir)) {
      perRoot.push({ dir, outcome: { ran: false, skipReason: "not covered by the plan bundle" } });
    }
  }
  return reportPlan(ctx, cwd, perRoot, {
    source: "bundle",
    commit: bundle.sha,
    fingerprint: bundle.fingerprint,
    pairing: workingTreeFingerprint(readWorkingTree(cwd)),
  });
}

/** where the agent can write: a bundle found there could have been written by the agent itself. */
function agentWritableRoots(ctx: LocalToolContext, cwd: string): string[] {
  const roots: string[] = [];
  for (const dir of [cwd, runnerEnv.GITHUB_WORKSPACE, ctx.tmpdir]) {
    if (!dir) continue;
    try {
      roots.push(realpathSync(resolve(dir)));
    } catch {
      // a root that does not exist holds nothing
    }
  }
  return roots;
}

/**
 * The bundle's text, once it is known to be the file the credentials job produced: the
 * path leads outside everything the agent can write, is a regular file (no symlink), and its
 * bytes hash to the digest the workflow passed from the plan job
 * (`ARKWARDEN_PLAN_BUNDLE_SHA256`). Without a digest nothing is read: a bundle the agent
 * could have forged binds nothing. The bytes read are the bytes hashed, so the file cannot
 * change between the check and the parse.
 */
function readAuthenticatedBundle(ctx: LocalToolContext, cwd: string, configured: string): string {
  const expected = actionEnv.ARKWARDEN_PLAN_BUNDLE_SHA256?.trim().toLowerCase();
  if (!expected || !/^[0-9a-f]{64}$/.test(expected)) {
    throw new Error("no sha256 digest of the plan bundle was supplied to verify it against");
  }
  const path = resolve(cwd, configured);
  if (!lstatSync(path).isFile()) throw new Error("the plan bundle is not a regular file");
  const real = realpathSync(path);
  for (const root of agentWritableRoots(ctx, cwd)) {
    if (real === root || real.startsWith(root.endsWith(sep) ? root : root + sep)) {
      throw new Error("the plan bundle sits where the agent can write, so it cannot be trusted");
    }
  }
  const bytes = readFileSync(real);
  if (bytes.length > MAX_BUNDLE_BYTES) throw new Error("the plan bundle is far too large");
  if (createHash("sha256").update(bytes).digest("hex") !== expected) {
    throw new Error("the plan bundle does not match the digest the plan job reported");
  }
  return bytes.toString("utf8");
}

/**
 * The plan for this run: executed here when the surface is a local session on a tree its
 * operator trusts (`planExecutes`, set only by the local server), read from a bundle
 * otherwise. Absent the flag, nothing is executed.
 */
export async function runPlanForRun(ctx: LocalToolContext, runners?: PlanRunners) {
  return ctx.planExecutes === true ? runPlan(ctx, runners) : runPlanFromBundle(ctx);
}

export function TerraformPlanTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_plan",
    description:
      "Report the planned change of the tree: in a local session (`--trust-tree`) it RUNS `terraform plan`; in an " +
      "Action run it NEVER runs terraform (the job holds no cloud credentials) and reads the plan bundle a separate " +
      "credentials job took of this exact commit and tree, answering the same fields without `plan_text`, or skipping " +
      "with `plan_in_credentials_job` when there is none (the skip is final: do not call it again; the " +
      "pull request opens as a draft and a verdict job judges the plan). What it reports: the planned change summary (resources to add / change / destroy), " +
      "any resource that would be DESTROYED or REPLACED, a blast-radius score (how much the fix touches), " +
      "and a plan-stability check (a second plan must match the first — a perpetual-diff smell otherwise). " +
      "Opt-in and degrades green — it auto-skips (returns `ran: false`, never fails the run) when no cloud " +
      "credentials are detected, terraform is not installed, or init/plan can't complete (plan needs live " +
      "provider/backend access). Call it after a fix to attach the real-world effect to the PR and surface " +
      "destructive changes for human review. **Multi-root aware:** it plans EVERY Terraform root in the repo " +
      "(`roots_planned`) and aggregates — counts summed, destructive/blast unioned — so you don't loop " +
      "yourself. Returns `plan_text` (the full human-readable plan(s), for a collapsed <details> block) and " +
      "`needs_human` (true when a high blast radius, a stateful destroy/replace, or a non-deterministic plan " +
      "means a human must review). Blast-radius pre-flight: `blocked_destructive` lists the stateful " +
      "destroy/replaces NOT covered by `allow_replace`, and `push_will_block: true` means a push in this " +
      "committing mode WOULD be blocked by the destroy guardrail — abandon now, before committing/pushing, " +
      "rather than wasting the round-trip. For an M2 modularization refactor, `refactor_safe: true` is the gate: " +
      "the plan is purely `moved` state operations (every resource address preserved via `moved {}` blocks, " +
      "zero add/change/destroy) — if a modularization PR's plan is NOT refactor_safe, fix the moved blocks " +
      "rather than accepting resource churn.",
    parameters: TerraformPlanParams,
    execute: execute(async () => runPlanForRun(ctx)),
  });
}
