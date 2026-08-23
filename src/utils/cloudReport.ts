import { randomUUID } from "node:crypto";
import * as core from "@actions/core";
import { parseRetryAfter, retry } from "@infraweaver-io/core/retry";
import { PRODUCT_NAME } from "#app/brand";
import { CROSSWALK_VERSION, packControlsForConcern } from "#app/mcp/crosswalk";
import { cyberEssentialsScore } from "#app/mcp/cyberEssentials";
import { ruleDocUrl } from "#app/mcp/terraform/decisions";
import { dedupeCaptures } from "#app/mcp/terraform/fixMemory";
import { riskScore } from "#app/mcp/terraform/risk";
import { scanSessionOf, upgradeStatementOf } from "#app/mcp/terraform/scanSession";
import { captureProvenTransforms } from "#app/mcp/terraform/transformPacks";
import { type Concern, concernKeyOf } from "#app/mcp/terraform/types";
import { concernVerificationStatus } from "#app/mcp/terraform/verification";

// The CE score is computed in the shared `cyberEssentials` module so the Assess
// report and this Cloud report report the identical number; re-exported here to
// keep this module's existing public surface (and the report test) intact.
export { cyberEssentialsScore } from "#app/mcp/cyberEssentials";

import type { ToolState } from "#app/toolState";
import { cloudOidcAudience, isBackendConfigured } from "#app/utils/apiUrl";
import { log } from "#app/utils/cli";
import { cloudRequest } from "#app/utils/cloudClient";

// The OIDC audience the tokenless path requests; resolved via `cloudOidcAudience()` so it
// matches the Cloud's `expectedOidcAudience()` and stays operator-overridable from a
// single place. Re-exported to preserve this module's public surface.
export { cloudOidcAudience };

/**
 * Resolve the credential to authenticate the Cloud report with, in order of
 * preference:
 *   1. An explicit `iwvr_` org token (the `api_token` input).
 *   2. A GitHub Actions OIDC token — the tokenless GitHub App path. Requires
 *      `permissions: id-token: write`; the App installation is the consent gate
 *      Cloud checks. Returns undefined when neither is available (pure OSS run).
 */
export async function resolveCloudCredential(
  apiToken: string | undefined,
): Promise<string | undefined> {
  if (apiToken) return apiToken;
  try {
    const oidc = await core.getIDToken(cloudOidcAudience());
    return oidc || undefined;
  } catch {
    // No `id-token: write` permission, or not running in GitHub Actions — the
    // run stays pure OSS and reports nothing.
    return undefined;
  }
}

/**
 * Ingest seam — POST a finished run's findings/posture to Infraweaver Cloud
 * so the dashboard reflects this repo. This is the explicit ORG-TOKEN path: the
 * caller passes the `iwvr_` token (the `api_token` input); the tokenless GitHub
 * App path reports differently and standalone OSS runs don't report at all.
 *
 * The wire shape matches infraweaver-ui `reportSchema`
 * (src/features/api/schemas.ts) — kept in sync by hand across the action ⇄ cloud
 * JSON boundary (the two codebases can't share types).
 */

/** The postures the Cloud accepts, mirrors infraweaver-ui `reportSchema.posture`.
 *  A const array rather than a bare union so the cross-repo contract test can
 *  compare the SET, not just assert that a type exists. */
export const CLOUD_POSTURES = ["clean", "advisory", "action-required"] as const;

export type CloudPosture = (typeof CLOUD_POSTURES)[number];

// The Cloud `run_mode` enum. The engine's mode NAME is title-cased ("Remediate"),
// so it must be lowered to the enum value or the server's run insert rejects it.
// NOTE: "generate" was removed with infra-generation (2026-06-22) — the engine can no
// longer select that mode, so it's dropped here too. "review" stays: the generic
// PR-review surface is still reachable (IncrementalReview / select_mode). "refactor"
// is the behaviour-preserving modularise verb (its proof rides in run.refactor below).
// The 2026-06-27 CI verbs (PolicyGate/UpdateDependencies/ModernizeDeprecated/
// CostOptimization) and the read-only posture verbs DriftDetect/ComplianceAudit
// lower 1:1 onto matching Cloud enum values — apply the Cloud run_mode enum +
// reportSchema additions BEFORE deploying this, or the run insert rejects.
// DASH-1 (2026-08-01) reversed the old "PR-review surfaces report as undefined"
// decision for IncrementalReview and its siblings. That reasoning held only while
// the Cloud had nowhere to PUT a PR-scoped run: dropping the mode meant such a run
// was indistinguishable from a misconfigured one. The Cloud now groups runs by
// pull request, so the mode is the thing that makes the grouping legible.
// (TerraformCodeReview remains absent — it is a review SURFACE reachable inside
// other modes rather than a verb a workflow selects.)
export const CLOUD_RUN_MODES = [
  "remediate",
  "assess",
  "review",
  "refactor",
  "remediate-refactor",
  "policygate",
  "updatedependencies",
  "modernizedeprecated",
  "costoptimization",
  "driftdetect",
  "complianceaudit",
  // DASH-1 the PR-scoped verbs. These shipped long before they had anywhere to
  // land: they reported as an UNKNOWN mode, so `normalizeMode` dropped them and
  // the Cloud recorded the run with no mode at all — a SummarizePr run was
  // indistinguishable from a misconfigured one. Apply the Cloud enum values
  // BEFORE the engine that emits them, as with every addition above.
  "summarizepr",
  "incrementalreview",
  "addressreviews",
  "resolveconflicts",
] as const;

// Exported as an ARRAY above (not the Set) so the cross-repo contract test can
// compare it against `contracts/report-wire.json` in order. The Set is the lookup
// `normalizeMode` uses.
const RUN_MODES: ReadonlySet<string> = new Set<string>(CLOUD_RUN_MODES);

// engine mode names that don't lower-case 1:1 onto the Cloud enum. The combined
// verb "RemediateAndRefactor" reports as "remediate-refactor" (its refactor proof
// still rides in run.refactor below, driven by toolState — independent of mode).
const RUN_MODE_ALIASES: Readonly<Record<string, string>> = {
  remediateandrefactor: "remediate-refactor",
};

/**
 * Posture from the open concern set — any critical/high ⇒ action-required.
 *
 * MUST STAY IDENTICAL TO the Cloud's `derivePosture` (infraweaver-ui
 * `src/features/api/report-ingest.ts`), which filters
 * `assessability === "fail" && !suppressed`. Both run over the same findings —
 * the engine's value rides on the wire and the Cloud re-derives on the paths
 * where it is absent — so two different predicates means one snapshot with two
 * postures and no way to tell which the customer is looking at.
 *
 * The `fail` half is not decoration. A `not-code-verifiable` concern is one the
 * engine deliberately declines to call a proven violation; counting it as
 * failing here would announce `action-required` for something we have said in
 * the same breath that code cannot decide.
 */
export function derivePosture(concerns: Concern[]): CloudPosture {
  const open = concerns.filter(
    (c) => concernVerificationStatus(c).status === "fail" && !c.suppression,
  );
  if (open.length === 0) return "clean";
  return open.some((c) => c.severity === "critical" || c.severity === "high")
    ? "action-required"
    : "advisory";
}

/**
 * DASH-1 — the pull request this run belongs to, from `GITHUB_REF`.
 *
 * GitHub sets `refs/pull/<n>/merge` (or `/head` on a fork) for every
 * pull_request-triggered run, whatever the event type or the selected mode. That
 * makes it a better source than the event payload: no plumbing through
 * `toolState`, and it is simply ABSENT on a push or schedule run — which is
 * exactly when there is no pull request to attribute the run to.
 *
 * Returns undefined for anything that isn't a PR ref, including a branch called
 * something like `refs/pull-requests/9`.
 */
export function pullRequestNumber(ref: string | undefined): number | undefined {
  const match = /^refs\/pull\/(\d+)\//.exec(ref ?? "");
  if (!match) return undefined;
  const n = Number(match[1]);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** Map the engine mode name to the Cloud run_mode enum; undefined for an
 *  unknown/custom mode so the server applies its own default. */
function normalizeMode(mode: string | undefined): string | undefined {
  if (!mode) return undefined;
  const m = mode.toLowerCase();
  const aliased = RUN_MODE_ALIASES[m] ?? m;
  return RUN_MODES.has(aliased) ? aliased : undefined;
}

/** the Cloud-bound refactor (modularise) verdicts, mirrors infraweaver-ui
 *  reportSchema.run.refactor.equivalence_verdict. Declared as a const array so the
 *  cross-repo contract test can compare the set itself, not just a type. */
export const REFACTOR_VERDICTS = [
  "equivalence-proven",
  "equivalence-failed",
  "equivalence-unverifiable",
  "proposed-unproven",
] as const;

export type RefactorVerdict = (typeof REFACTOR_VERDICTS)[number];

/**
 * The refactor (modularise) proof for the Cloud report, or undefined on a
 * non-refactor run (so the wire omits it). Built from the recorded keys-free
 * EQUIVALENCE proof when one ran (b.1/b.2/b.3), else the b.4 `proposed — unproven`
 * marker — an equivalence proof always wins, so a change is never both. Asserts
 * only what the engine proved: a failed/absent proof is reported as such, never
 * upgraded. Pure over `toolState`. Mirrors infraweaver-ui reportSchema.run.refactor.
 */
export function buildRefactorReport(toolState: ToolState):
  | {
      equivalence_verdict: RefactorVerdict;
      proposed_unproven: boolean;
      moved_block_count: number;
      uncovered_moves: number;
    }
  | undefined {
  const session = scanSessionOf(toolState);
  const eq = session.refactorEquivalence;
  const proposedUnproven = session.refactorProposedUnproven === true;
  if (!eq && !proposedUnproven) return undefined;
  // `unverifiable` is reported as itself, not folded into "failed". Both fail the
  // gate; only one of them is a claim about the customer's infrastructure.
  const verdict: RefactorVerdict = eq
    ? eq.equivalent
      ? "equivalence-proven"
      : eq.verdict === "unverifiable"
        ? "equivalence-unverifiable"
        : "equivalence-failed"
    : "proposed-unproven";
  return {
    equivalence_verdict: verdict,
    proposed_unproven: verdict === "proposed-unproven",
    moved_block_count: eq?.moves_detected ?? 0,
    uncovered_moves: eq?.uncovered_moves.length ?? 0,
  };
}

/** A `remediation_hint` that is just a URL (checkov's `guideline`, tflint's rule
 *  link) is the rule's docs page, not guidance — and it already surfaces as `doc_url`
 *  (ruleDocUrl reads the URL-valued hint). Emitting it as the hint too makes the
 *  dashboard render a bare URL where actionable text belongs, so drop it here. A real
 *  text hint (trivy's `Resolution`, the fmt hint) is kept. */
function textualHint(hint: string | null | undefined): string | undefined {
  const trimmed = hint?.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed)) return undefined;
  return trimmed;
}

// The server's per-field zod caps (infraweaver-ui reportFindingSchema — hand-synced).
// Mirrored HERE because the server's `findings` array has no `.catch()`: one
// oversize string (an external-feed title, a giant validate `detail`, a long
// inline waiver reason) would 400 the entire snapshot. Truncating the field
// keeps the report deliverable; losing the tail of one string beats losing
// the whole scan.
const WIRE_CAPS = {
  rule_id: 256,
  evidence: 2000,
  file: 1024,
  code_snippet: 2000,
  remediation_hint: 2000,
  doc_url: 2048,
  suppression_reason: 500,
  suppression_expires: 32,
} as const;

function capWire(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function capWireOpt(text: string | undefined, max: number): string | undefined {
  return text === undefined ? undefined : capWire(text, max);
}

/** Build the `/report` request body from the finished run's tool state. Exported
 *  for tests; pure (reads only `toolState` + GitHub env). */
export function buildReportBody(toolState: ToolState) {
  const concerns = scanSessionOf(toolState).lastScanConcerns ?? [];
  const findings = concerns.slice(0, 2000).map((c) => ({
    concern_id: c.id,
    concern_key: concernKeyOf(c),
    source: c.source,
    rule_id: capWire(c.rule_id, WIRE_CAPS.rule_id),
    severity: c.severity,
    category: c.category,
    // The engine already decides this per concern — `fail` for a code-verified
    // violation, `not-code-verifiable` for one whose remediation is a human
    // decision IaC cannot prove either way (an IAM least-privilege call, a KMS
    // key policy). It was computed and then not sent, so the Cloud's schema
    // default stamped `fail` on ALL of them.
    //
    // That default turned a deliberate refusal to claim into a claim. The
    // verification taxonomy exists so the engine never asserts something it
    // cannot see from code; dropping the field on the wire re-asserted it one
    // layer down, where the control rollup reads `fail` as "code-verified
    // violation" and posture counts it as failing. Sending the real status is
    // the whole point of having computed it.
    assessability: concernVerificationStatus(c).status,
    evidence: capWire(c.evidence, WIRE_CAPS.evidence),
    file: capWire(c.location.file, WIRE_CAPS.file),
    line: c.location.line ?? undefined,
    remediation_hint: capWireOpt(textualHint(c.remediation_hint), WIRE_CAPS.remediation_hint),
    // The offending source line(s) the scanner flagged + the rule's canonical
    // docs page — so the finding detail shows the exact code and a working
    // "Open rule docs" link instead of placeholders.
    code_snippet: capWireOpt(c.code_snippet ?? undefined, WIRE_CAPS.code_snippet),
    doc_url: capWireOpt(ruleDocUrl(c) ?? undefined, WIRE_CAPS.doc_url),
    // The maintained-pack control ids this concern evidences (CE / ISO 27001 /
    // NCSC), the engine⇄Cloud join key the dashboard's per-control verdicts and
    // required-control gate key on (empty array = no mapping). See
    // crosswalk.packControlsForConcern — hand-synced with infraweaver-ui pack.ts.
    compliance: packControlsForConcern(c),
    // 2b-viii: the composite risk score (CVSS anchor + exposure + fix-with-proof
    // boost) so the Cloud dashboard can surface the "top N that matter".
    risk_score: riskScore(c),
    ...(c.suppression
      ? {
          suppressed: true as const,
          suppression_reason: capWire(c.suppression.reason, WIRE_CAPS.suppression_reason),
          suppression_source: c.suppression.source,
          suppression_expires: capWireOpt(
            c.suppression.expires ?? undefined,
            WIRE_CAPS.suppression_expires,
          ),
        }
      : {}),
  }));

  const runNumber = Number(process.env.GITHUB_RUN_NUMBER);
  // DASH-1 which pull request this run belongs to, so the Cloud can group runs by
  // PR instead of only by repo. Read from GITHUB_REF (`refs/pull/<n>/merge`)
  // rather than the event payload: it is present for EVERY pull_request-triggered
  // run whatever the mode or event type, needs no plumbing through toolState, and
  // is absent on a push/schedule run — which is exactly when there is no PR.
  const prNumber = pullRequestNumber(process.env.GITHUB_REF);
  // The refactor (modularise) proof, present only on a Refactor run — keeps the
  // wire clean (and the server's run.refactor optional) on every other mode.
  const refactor = buildRefactorReport(toolState);
  // the proven-fix patterns captured this run (a finding-type that went
  // ✗→✓). Only present when fix_memory is on (capture is gated in verify), and
  // deduped to one per finding-type. Cloud upserts these into the org library.
  const provenFixes = dedupeCaptures(scanSessionOf(toolState).provenFixCaptures ?? []).map((p) => ({
    finding_type: p.finding_type,
    source: p.source ?? undefined,
    canonical_class: p.canonical_class ?? undefined,
    category: p.category,
    title: p.title,
    description: p.description ?? undefined,
    remediation_hint: p.remediation_hint ?? undefined,
    before_example: p.before_example ?? undefined,
  }));
  // the provider-upgrade transforms this run's PLAN proved out. Computed
  // from the same statement the signed evidence carries, so the org library and
  // the signed artefact can never disagree about what was proven. Empty unless a
  // pack applied AND the plan came back clean — a transform that needed a human
  // is deliberately excluded, since a human intervening is not evidence that the
  // transform is safe unattended, which is the only claim the counter makes.
  const session = scanSessionOf(toolState);
  const provenTransforms = captureProvenTransforms(
    upgradeStatementOf(session),
    session.transformMatches ?? [],
  );
  // SKIP-1 — native scanner-skip directives with no corresponding concern. These
  // are the suppressions the dashboard is otherwise BLIND to: the owning scanner
  // drops the finding before it reaches our gate, posture or evidence bundle, so
  // an org can carry a `#checkov:skip` that hides a real issue indefinitely and
  // see nothing anywhere. Capped like `findings` so a pathological tree can't
  // make the report unbounded.
  const orphanNativeSkips = (session.orphanNativeSkips ?? []).slice(0, 500).map((s) => ({
    file: s.file,
    line: s.line,
    tool: s.tool,
    rule: s.rule,
    // LLM01 / stored-XSS class: `reason` is the free text after the colon in a
    // comment in the customer's own source. It is rendered as text, never HTML,
    // and never interpolated into a prompt without the untrusted-data notice.
    reason: s.reason,
    expires: s.expires ?? undefined,
  }));
  return {
    commit_sha: process.env.GITHUB_SHA || undefined,
    posture: derivePosture(concerns),
    // Cyber Essentials posture (0–100) — what the dashboard's "CE SCORE" shows.
    ce_score: cyberEssentialsScore(concerns),
    prs_open: toolState.remediationPrsOpened,
    findings,
    ...(provenFixes.length ? { proven_fixes: provenFixes } : {}),
    ...(provenTransforms.length ? { proven_transforms: provenTransforms } : {}),
    // Sent even when EMPTY, unlike the two above. Cloud replaces the repo's set
    // per report, so an omitted key and an empty array would be indistinguishable
    // — and the run where the last orphan skip is finally cleaned up is exactly
    // the run that has to clear the dashboard. Only omitted when no scan ran at
    // all (undefined), which must not be read as "all clear".
    ...(session.orphanNativeSkips ? { orphan_native_skips: orphanNativeSkips } : {}),
    run: {
      run_number: Number.isInteger(runNumber) ? runNumber : undefined,
      // The CI run's native id — the same value patchWorkflowRunFields PATCHes
      // /workflow-run/{id} with, so Cloud can attach the late usage/cost telemetry
      // to the run row this report creates.
      external_run_id: process.env.GITHUB_RUN_ID || undefined,
      mode: normalizeMode(toolState.selectedMode),
      // DASH-1 — undefined on a push/schedule run, which is what tells the Cloud
      // this run belongs to the repo's posture rather than to a pull request.
      pr_number: prNumber,
      trigger: process.env.GITHUB_EVENT_NAME || undefined,
      status: "success" as const,
      // The engine crosswalk revision each finding's `compliance[]` was computed
      // against — stamped so a historical run's verdicts stay reproducible after
      // the rule-pack moves (Cloud stamps its own pack version at ingest).
      engine_crosswalk_version: CROSSWALK_VERSION,
      ...(refactor ? { refactor } : {}),
    },
  };
}

/**
 * Best-effort report of this run to Infraweaver Cloud. No-ops (silently) when:
 *   - `API_URL` unset — standalone BYOK; don't POST into the marketing host.
 *   - no scan ran (`lastScanConcerns` undefined) — nothing to report.
 *   - no credential — neither an `api_token` nor a mintable GitHub Actions OIDC
 *     token (no `id-token: write`); the run stays pure OSS.
 * A network/Cloud failure is logged at debug and swallowed — reporting must
 * never flip an already-successful run outcome.
 */
export async function reportToCloud(input: {
  toolState: ToolState;
  repo: { owner: string; name: string };
  apiToken: string | undefined;
}): Promise<void> {
  if (!isBackendConfigured()) return;
  if (!scanSessionOf(input.toolState).lastScanConcerns) {
    log.debug("cloud report skipped: no scan concerns recorded this run");
    return;
  }

  // Prefer the explicit org token; otherwise fall back to a tokenless OIDC token.
  const credential = await resolveCloudCredential(input.apiToken);
  if (!credential) {
    log.debug("cloud report skipped: no credential (api_token absent + OIDC unavailable)");
    return;
  }

  try {
    // Inside the try: a throw here (e.g. malformed concern) must surface as a
    // visible warning, not unwind into finalizeSuccessRun's catch and vanish.
    const body = buildReportBody(input.toolState);

    // One key for this report, generated ONCE and resent on every attempt — that
    // is the whole mechanism. The Cloud recognises the resend and answers from the
    // row the first attempt wrote, so a request that timed out AFTER the server
    // committed is not ingested twice. Generating it per attempt would defeat it,
    // which is why it lives outside the retry callback.
    //
    // Deliberately not `external_run_id`: that is GITHUB_RUN_ID, which two
    // Infraweaver steps in one workflow legitimately share, so it cannot tell a
    // resend apart from a second, genuinely different report.
    const reportKey = randomUUID();

    const response = await retry(
      async () => {
        const r = await cloudRequest({
          path: `/api/repo/${input.repo.owner}/${input.repo.name}/report`,
          method: "POST",
          credential,
          headers: { "idempotency-key": reportKey },
          json: body,
        });
        // A 4xx is the server's considered verdict — a rejected enum, an expired
        // token, a plan gate. Retrying it just repeats the same answer more slowly,
        // so only 5xx and 429 (a capacity signal, not a verdict) are retried.
        if (r.status >= 500 || r.status === 429) {
          const err: Error & { status?: number; retryAfterMs?: number } = new Error(
            `cloud report: ${r.status}`,
          );
          err.status = r.status;
          const hint = parseRetryAfter(r.headers.get("retry-after"));
          if (hint !== undefined) err.retryAfterMs = hint;
          // Drain the unused body so undici returns the socket to the pool
          // promptly rather than pinning it until GC.
          await r.body?.cancel();
          throw err;
        }
        return r;
      },
      {
        // Three attempts over ~6s. The report is the LAST thing a run does, so the
        // budget is bounded by what a finished job may reasonably linger for — long
        // enough to ride out a deploy blip or a load-shed 503, short enough that a
        // genuinely down Cloud does not hold the runner.
        maxAttempts: 3,
        delayMs: 2000,
        label: "cloud report",
        // WIDER than the shared default, which retries only 429/502/503/504.
        // That default is calibrated for calls that may not be safe to repeat; a
        // bare 500 is excluded because repeating a non-idempotent write on one is
        // how you get a duplicate. This request carries an idempotency key, so
        // repeating it is free — and a 500 from a Cloud mid-deploy is exactly the
        // transient the retry exists for.
        shouldRetry: (error) => {
          const status = (error as { status?: number } | null)?.status;
          return status !== undefined && (status >= 500 || status === 429);
        },
      },
    );

    if (!response.ok) {
      // Promoted debug → warning with the response body: a dropped report is the
      // dashboard silently going stale, which is worth a CI line to diagnose.
      const detail = await response.text().catch(() => "(no body)");
      log.warning(`cloud report rejected (${response.status}): ${detail}`);
      return;
    }
    log.info(`» reported ${body.findings.length} finding(s) to ${PRODUCT_NAME} Cloud`);
  } catch (error) {
    log.warning(`cloud report failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
