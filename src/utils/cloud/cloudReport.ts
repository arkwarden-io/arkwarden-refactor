import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { errorMessage } from "@arkwarden/core/errors";
import { isTransientServerError, parseRetryAfter, retry } from "@arkwarden/core/retry";
import { ENGINE_CROSSWALK_VERSION } from "@arkwarden/crosswalk/mapping";
import type { ReviewBlock, RunProvider } from "@arkwarden/report-contract/contract";
import type {
  Posture as CloudPosture,
  EquivalenceVerdict as RefactorVerdict,
} from "@arkwarden/report-contract/enums";
import { RUN_MODES as WIRE_RUN_MODES } from "@arkwarden/report-contract/enums";
import { capWire, WIRE_LIMITS } from "@arkwarden/report-contract/limits";
import { derivePosture as scorePosture } from "@arkwarden/report-contract/posture";
import { PRODUCT_NAME } from "#app/brand";
import { packControlsForConcern } from "#app/mcp/crosswalk";
import { cyberEssentialsScore } from "#app/mcp/cyberEssentials";
import { runMode } from "#app/mcp/guardrails/paths";
import { redactEgress, snippetForEgress } from "#app/mcp/terraform/egressRedaction";
import { dedupeCaptures } from "#app/mcp/terraform/fixMemory";
import { refactorProofForTree } from "#app/mcp/terraform/proofBinding";
import { riskScore } from "#app/mcp/terraform/risk";
import { type CloudFeed, scanSessionOf, upgradeStatementOf } from "#app/mcp/terraform/scanSession";
import type { StandardsReport } from "#app/mcp/terraform/standardsReport";
import { captureProvenTransforms } from "#app/mcp/terraform/transformPacks";
import { concernVerificationStatus } from "#app/mcp/terraform/verification";
import { type Concern, concernKeyOf, ruleDocUrl } from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import { cloudOidcAudience, isBackendConfigured } from "#app/utils/cloud/apiUrl";
import { cloudRequest } from "#app/utils/cloud/cloudClient";
import {
  type CloudOnlyFinding,
  cloudOnlyFindings,
  cloudRefFields,
} from "#app/utils/cloud/cloudFindings";
import { runDimensionsOf } from "#app/utils/cloud/runDimensions";
import { runProvidersOf } from "#app/utils/cloud/runProviders";
import { mintOidcToken } from "#app/utils/github/github";
import { runnerEnv } from "#app/utils/processEnv";

// The CE score is computed in the shared `cyberEssentials` module so the Assess
// report and this Cloud report report the identical number; re-exported here to
// keep this module's existing public surface (and the report test) intact.
export { cyberEssentialsScore } from "#app/mcp/cyberEssentials";

/**
 * Resolve the credential to authenticate the Cloud report with, in order of
 * preference:
 *   1. An explicit `akw_` org token (the `api_token` input).
 *   2. A GitHub Actions OIDC token — the tokenless GitHub App path. Requires
 *      `permissions: id-token: write`; the App installation is the consent gate
 *      Cloud checks. Returns undefined when neither is available (pure OSS run).
 */
async function resolveCloudCredential(apiToken: string | undefined): Promise<string | undefined> {
  if (apiToken) return apiToken;
  try {
    const oidc = await mintOidcToken(cloudOidcAudience());
    return oidc || undefined;
  } catch {
    // No `id-token: write` permission, or not running in GitHub Actions — the
    // run stays pure OSS and reports nothing.
    return undefined;
  }
}

/**
 * Ingest seam — POST a finished run's findings/posture to ArkWarden Cloud
 * so the dashboard reflects this repo. This is the explicit ORG-TOKEN path: the
 * caller passes the `akw_` token (the `api_token` input); the tokenless GitHub
 * App path reports differently and standalone OSS runs don't report at all.
 *
 * The wire shape matches arkwarden-cloud `reportSchema`
 * (src/domain/wire/schemas.ts). It is no longer kept in step by hand: both sides
 * build their vocabularies and caps from `@arkwarden/report-contract`, so a
 * value one side does not carry fails to type-check rather than 400ing a run.
 */

// The wire vocabularies come from `@arkwarden/report-contract/enums` — the
// same declaration the Cloud validates against, so the two cannot hold different
// sets. (This module used to re-export them under CLOUD_* aliases; nothing ever
// imported the aliases, so they are gone — import the package directly.)
//
// ADDING A VALUE IS STILL A CLOUD-FIRST CHANGE. The server rejects a value its
// enum does not carry, and a report is a whole snapshot rather than a delta, so a
// value the Cloud has not deployed yet does not degrade one field — it 400s every
// customer's run at once. Publish the Cloud's enum, then the package, then bump
// the engine.

// The lookup `normalizeMode` uses. The exported array above is the contract; this
// is only its membership test.
const RUN_MODE_SET: ReadonlySet<string> = new Set<string>(WIRE_RUN_MODES);

// engine mode names that don't lower-case 1:1 onto the Cloud enum. The combined
// verb "RemediateAndRefactor" reports as "remediate-refactor" (its refactor proof
// still rides in run.refactor below, driven by toolState — independent of mode).
const RUN_MODE_ALIASES: Readonly<Record<string, string>> = {
  remediateandrefactor: "remediate-refactor",
  tfreview: "terraformcodereview",
};

/**
 * Posture from the open concern set — any critical/high ⇒ action-required.
 *
 * The DERIVATION is `@arkwarden/report-contract`'s `derivePosture`, the same
 * function object the Cloud runs. This module used to carry its own copy under a
 * comment promising it would stay identical to the Cloud's, which is precisely
 * the arrangement the shared module exists to end: a promise in a comment is not
 * a mechanism, and the two copies had already drifted once — the engine filtered
 * on `!suppressed` alone while the Cloud also required `assessability === "fail"`,
 * and they agreed only because the engine was not sending `assessability` at all.
 * One snapshot carrying two postures is invisible until a customer asks which
 * number is right.
 *
 * What stays here is the only engine-specific half: mapping a `Concern` onto the
 * `ScorableFinding` the shared predicate scores. It is deliberately the SAME
 * mapping `buildReportBody` puts on the wire below — `assessability` from
 * `concernVerificationStatus`, `suppressed` from the presence of a suppression —
 * so the posture this engine reports and the one the Cloud re-derives from the
 * findings it received are the same code over the same inputs.
 *
 * The `fail` half of the predicate is not decoration. A `not-code-verifiable`
 * concern is one the engine deliberately declines to call a proven violation;
 * counting it as failing would announce `action-required` for something we have
 * said in the same breath that code cannot decide.
 */
export function derivePosture(concerns: Concern[]): CloudPosture {
  return scorePosture(
    concerns.map((c) => ({
      severity: c.severity,
      assessability: concernVerificationStatus(c).status,
      suppressed: c.suppression !== undefined,
    })),
  );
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
  return RUN_MODE_SET.has(aliased) ? aliased : undefined;
}

/**
 * The refactor (modularise) proof for the Cloud report, or undefined on a
 * non-refactor run (so the wire omits it). Built from the recorded keys-free
 * EQUIVALENCE proof when one ran (b.1/b.2/b.3), else the b.4 `proposed — unproven`
 * marker — an equivalence proof always wins, so a change is never both. Asserts
 * only what the engine proved: a failed/absent proof is reported as such, never
 * upgraded. Pure over `toolState`. Mirrors arkwarden-cloud reportSchema.run.refactor.
 */
function buildRefactorReport(toolState: ToolState):
  | {
      equivalence_verdict: RefactorVerdict;
      proposed_unproven: boolean;
      moved_block_count: number;
      uncovered_moves: number;
    }
  | undefined {
  const session = scanSessionOf(toolState);
  // a proof the tree has outgrown reports as unverifiable, never as the verdict it once held
  const eq = refactorProofForTree(session, process.cwd());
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

/**
 * The findings-gate verdict as the report states it: what the outputs emitted,
 * `inconclusive` when the gate ran and could not look at everything, and null
 * when it was never evaluated. Never a pass for either of the last two.
 */
function reportedGate(toolState: ToolState): ReviewBlock["gate"] {
  const session = scanSessionOf(toolState);
  return session.gateVerdict ?? (session.gateInconclusive ? "inconclusive" : null);
}

/**
 * The `run.review` block of a customer-PR review, or undefined on every other
 * run. A review is PR-scoped: the Cloud records the run and this block and
 * leaves the repository's findings and posture as they were, which is why a
 * review report carries no findings of its own. The gate is the verdict the
 * findings outputs emitted; `inconclusive` when it could not decide, null when
 * it was never evaluated, never a pass.
 */
export function buildReviewBlock(toolState: ToolState): ReviewBlock | undefined {
  const session = scanSessionOf(toolState);
  const delta = session.gateDelta;
  if (!delta) return undefined;
  const outcome = toolState.reviewOutcome;
  const reviewUrl = outcome?.reviewUrl;
  return {
    base_sha: capWire(delta.baseSha, WIRE_CAPS.review_sha),
    head_sha: capWire(delta.headSha, WIRE_CAPS.review_sha),
    introduced: delta.introduced.length,
    resolved: delta.resolved.length,
    unchanged: delta.unchanged.length,
    gate: reportedGate(toolState),
    comments_posted: outcome?.commentsPosted ?? 0,
    comments_withheld: outcome?.commentsWithheld ?? 0,
    suggestions_proven: outcome?.suggestionsProven ?? 0,
    suggestions_unproven: outcome?.suggestionsUnproven ?? 0,
    // a clipped URL is a broken link; the Cloud drops the whole block over one
    ...(reviewUrl?.startsWith("https://") && reviewUrl.length <= WIRE_CAPS.review_url
      ? { review_url: reviewUrl }
      : {}),
    introduced_findings: delta.introduced.slice(0, WIRE_CAPS.review_findings).map((f) => ({
      rule_id: capWire(f.concern.rule_id, WIRE_CAPS.rule_id),
      severity: f.concern.severity,
      file: capWire(f.concern.location.file, WIRE_CAPS.file),
      ...(f.address ? { resource: capWire(f.address, WIRE_CAPS.review_resource) } : {}),
    })),
  };
}

/**
 * The `run.review` block of a run that belongs to no pull request, which is what
 * fills the Cloud's "latest gate by branch" card: the gate is the whole point,
 * so a run on a branch states it even though it reviewed nothing. Undefined when
 * the gate was never evaluated (nothing to state) or there is no commit to state
 * it for. There is no base scan on a branch, so the counts are against the
 * committed baseline (every active finding is new without one), `resolved` is 0
 * and `base_sha` repeats the head. Nothing was posted, so the review counts are 0.
 */
export function buildBranchGateBlock(toolState: ToolState): ReviewBlock | undefined {
  const session = scanSessionOf(toolState);
  const gate = reportedGate(toolState);
  const sha = runnerEnv.GITHUB_SHA;
  const newConcerns = session.gateNewConcerns;
  if (session.gateDelta || !session.gateConcerns || !newConcerns || gate === null || !sha) {
    return undefined;
  }
  const active = session.gateConcerns.filter((c) => !c.suppression);
  return {
    base_sha: capWire(sha, WIRE_CAPS.review_sha),
    head_sha: capWire(sha, WIRE_CAPS.review_sha),
    introduced: newConcerns.length,
    resolved: 0,
    unchanged: active.length - newConcerns.length,
    gate,
    comments_posted: 0,
    comments_withheld: 0,
    suggestions_proven: 0,
    suggestions_unproven: 0,
    introduced_findings: newConcerns.slice(0, WIRE_CAPS.review_findings).map((c) => ({
      rule_id: capWire(c.rule_id, WIRE_CAPS.rule_id),
      severity: c.severity,
      file: capWire(c.location.file, WIRE_CAPS.file),
    })),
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

// The server's per-field caps, from the shared contract rather than restated.
// Truncating HERE is what keeps a report deliverable: the server's `findings`
// array has no `.catch()`, so one oversize string (an external-feed title, a giant
// validate `detail`, a long inline waiver reason) would 400 the entire snapshot.
// Losing the tail of one string beats losing the whole scan — and an engine cap
// ABOVE the Cloud's does not clip a field, it fails the request, which is the
// asymmetry that makes one shared number worth more than two agreeing ones.
const WIRE_CAPS = WIRE_LIMITS;

/** `capWire` for an optional field. The truncation itself — marker included —
 *  is the package's, so there is one truncation semantic rather than two. */
function capWireOpt(text: string | undefined, max: number): string | undefined {
  return text === undefined ? undefined : capWire(text, max);
}

/**
 * The standards report, field by field and capped. `conforming` and
 * `inconclusive` stay separate lists: a rule that did not run must never reach
 * the dashboard as one that ran clean.
 */
function standardsReportWire(r: StandardsReport) {
  const rows = <T>(list: T[]) => list.slice(0, WIRE_CAPS.standards_rows);
  const text = (s: string) => capWire(s, WIRE_CAPS.standards_text);
  const rule = (s: string) => capWire(s, WIRE_CAPS.rule_id);
  const ruleRow = (row: StandardsReport["violations"][number]) => ({
    rule: rule(row.rule),
    title: text(row.title),
    band: row.band,
    count: row.count,
    first: { file: capWire(row.first.file, WIRE_CAPS.file), line: row.first.line },
  });
  return {
    conventions: rows(r.conventions).map((c) => ({
      id: capWire(c.id, 128),
      title: text(c.title),
      verdict: c.verdict,
      adopted: c.adopted,
      total: c.total,
      evidence: text(c.evidence),
    })),
    violations: rows(r.violations).map(ruleRow),
    convention_departures: rows(r.convention_departures).map(ruleRow),
    conforming: rows(r.conforming).map((c) => ({ rule: rule(c.rule), title: text(c.title) })),
    inconclusive: rows(r.inconclusive).map((c) => ({
      rule: rule(c.rule),
      title: text(c.title),
      reason: text(c.reason),
    })),
    ...(r.coverage_gap !== undefined ? { coverage_gap: text(r.coverage_gap) } : {}),
    summary: {
      violations: r.summary.violations,
      convention_departures: r.summary.convention_departures,
      conforming: r.summary.conforming,
      inconclusive: r.summary.inconclusive,
      applicable_rules: r.summary.applicable_rules,
      files_scanned: r.summary.files_scanned,
      complete: r.summary.complete,
      clean: r.summary.clean,
    },
  };
}

/** One scan concern as a report finding, with the live-cloud facts of the feed that raised it. */
function concernFindingOf(c: Concern, cloud: CloudFeed | undefined) {
  return {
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
    // LLM02: evidence and the flagged source line are repo-derived and can carry a
    // secret, so they are scrubbed before they leave the run (findings.ts does the
    // same for SARIF). A finding about a secret sends no source line at all.
    evidence: capWire(redactEgress(c.evidence), WIRE_CAPS.evidence),
    // what the check looks for and why it matters, in the scanner's own words
    description: capWireOpt(
      redactEgress(c.description)?.trim() || undefined,
      WIRE_CAPS.finding_description,
    ),
    file: capWire(c.location.file, WIRE_CAPS.file),
    line: c.location.line ?? undefined,
    remediation_hint: capWireOpt(
      textualHint(redactEgress(c.remediation_hint)),
      WIRE_CAPS.remediation_hint,
    ),
    // The offending source line(s) the scanner flagged + the rule's canonical
    // docs page — so the finding detail shows the exact code and a working
    // "Open rule docs" link instead of placeholders.
    code_snippet: capWireOpt(snippetForEgress(c) ?? undefined, WIRE_CAPS.code_snippet),
    doc_url: capWireOpt(ruleDocUrl(c) ?? undefined, WIRE_CAPS.doc_url),
    // The maintained-pack control ids this concern evidences (CE / ISO 27001 /
    // NCSC), the engine⇄Cloud join key the dashboard's per-control verdicts and
    // required-control gate key on (empty array = no mapping). See
    // crosswalk.packControlsForConcern — hand-synced with arkwarden-cloud pack.ts.
    compliance: packControlsForConcern(c),
    // 2b-viii: the composite risk score (CVSS anchor + exposure + fix-with-proof
    // boost) so the Cloud dashboard can surface the "top N that matter".
    risk_score: riskScore(c),
    // a live-cloud finding's scanner uid, its resource and what Import says of it
    ...cloudRefFields(cloud?.refs.get(c.id)),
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
  };
}

/**
 * One finding as the report carries it: a scan concern, or a live-cloud finding with no concern.
 * The second has none of the first's file, snippet, score or hint, which the Cloud reads as
 * optional, so each is typed as absent rather than the union being cast to the first shape.
 */
type ConcernFinding = ReturnType<typeof concernFindingOf>;
type ReportFinding =
  | ConcernFinding
  | (CloudOnlyFinding & {
      [K in Exclude<keyof ConcernFinding, keyof CloudOnlyFinding>]?: undefined;
    });

/**
 * The AI model the run resolved, capped to the contract's `run_model` limit; absent when the
 * run named none (a scan-only run, or a harness that picked nothing). The harnesses write the
 * model they actually ran back onto `toolState.model`, auto-selected picks included.
 */
function runModelOf(model: string | undefined): string | undefined {
  const name = model?.trim();
  return name ? capWire(name, WIRE_CAPS.run_model) : undefined;
}

/** Build the `/report` request body from the finished run's tool state. Exported
 *  for tests; pure (reads only `toolState` + GitHub env). */
export function buildReportBody(toolState: ToolState, pinnedMode?: string | undefined) {
  const concerns = scanSessionOf(toolState).lastScanConcerns ?? [];
  const cloud = scanSessionOf(toolState).cloudFindings;
  const concernFindings = concerns
    .slice(0, WIRE_CAPS.findings)
    .map((c) => concernFindingOf(c, cloud));

  // The scan's findings first, then the live-cloud ones that have no concern (a resource no Terraform
  // manages, a passing check): the report's cap never costs a failing concern its place.
  // The Cloud reads every key a cloud-only finding omits as optional (it has no file, no snippet, no
  // score), so they join the scan's findings under that one shape.
  const all: ReportFinding[] = [...concernFindings, ...cloudOnlyFindings(cloud)];
  const findings = all.slice(0, WIRE_CAPS.findings);
  // Stated only when the scan's coverage is known. The wire cap cuts more, and without a cloud
  // feed that is complete (`CloudFeed.complete`) the live-cloud (`reviewer`) findings were not all read.
  const scanIncomplete = scanSessionOf(toolState).lastScanIncomplete;
  const incomplete =
    scanIncomplete &&
    [
      ...new Set([
        ...scanIncomplete,
        ...concerns.slice(WIRE_CAPS.findings).map((c) => c.source),
        ...all.slice(WIRE_CAPS.findings).map((f) => f.source),
        ...(!cloud?.complete ? ["reviewer"] : []),
      ]),
    ].sort();

  const runNumber = Number(runnerEnv.GITHUB_RUN_NUMBER);
  // DASH-1 which pull request this run belongs to, so the Cloud can group runs by
  // PR instead of only by repo. Read from GITHUB_REF (`refs/pull/<n>/merge`)
  // rather than the event payload: it is present for EVERY pull_request-triggered
  // run whatever the mode or event type, needs no plumbing through toolState, and
  // is absent on a push/schedule run — which is exactly when there is no PR.
  const prNumber = pullRequestNumber(runnerEnv.GITHUB_REF);
  // The refactor (modularise) proof, present only on a Refactor run — keeps the
  // wire clean (and the server's run.refactor optional) on every other mode.
  const refactor = buildRefactorReport(toolState);
  const branchGate = buildBranchGateBlock(toolState);
  // the proven-fix patterns captured this run (a finding-type that went
  // ✗→✓). Only present when fix_memory is on (capture is gated in verify), and
  // deduped to one per finding-type. Cloud upserts these into the org library.
  const provenFixes = dedupeCaptures(scanSessionOf(toolState).provenFixCaptures ?? []).map((p) => ({
    finding_type: p.finding_type,
    source: p.source ?? undefined,
    canonical_class: p.canonical_class ?? undefined,
    category: p.category,
    title: p.title,
    // captures are scrubbed when made; this covers a pattern read back from a committed library
    description: redactEgress(p.description) ?? undefined,
    remediation_hint: redactEgress(p.remediation_hint) ?? undefined,
    before_example: redactEgress(p.before_example) ?? undefined,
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
  const orphanNativeSkips = (session.orphanNativeSkips ?? [])
    .slice(0, WIRE_CAPS.orphan_native_skips)
    .map((s) => ({
      // capped like every other string on the wire: one oversize value would
      // reject the whole snapshot, and these come straight out of the customer's
      // comments
      file: capWire(s.file, WIRE_CAPS.file),
      line: s.line,
      tool: s.tool,
      rule: capWire(s.rule, WIRE_CAPS.rule_id),
      // LLM01 / stored-XSS class: `reason` is the free text after the colon in a
      // comment in the customer's own source. It is rendered as text, never HTML,
      // and never interpolated into a prompt without the untrusted-data notice.
      reason: capWire(s.reason, WIRE_CAPS.suppression_reason),
      expires: s.expires ?? undefined,
    }));
  return {
    commit_sha: runnerEnv.GITHUB_SHA || undefined,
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
    ...(session.standardsReport
      ? { standards_report: standardsReportWire(session.standardsReport) }
      : {}),
    run: {
      run_number: Number.isInteger(runNumber) ? runNumber : undefined,
      // The CI run's native id — the same value patchWorkflowRunFields PATCHes
      // /workflow-run/{id} with, so Cloud can attach the late usage/cost telemetry
      // to the run row this report creates.
      external_run_id: runnerEnv.GITHUB_RUN_ID || undefined,
      // a pinned run need not call select_mode, so the pinned mode stands in
      mode: normalizeMode(runMode({ toolState, payload: { mode: pinnedMode } })),
      // DASH-1 — undefined on a push/schedule run, which is what tells the Cloud
      // this run belongs to the repo's posture rather than to a pull request.
      pr_number: prNumber,
      trigger: runnerEnv.GITHUB_EVENT_NAME || undefined,
      model: runModelOf(toolState.model),
      ...runDimensionsOf(toolState),
      ...providersField(),
      status: "success" as const,
      ...(incomplete ? { incomplete_sources: incomplete } : {}),
      // The engine crosswalk revision each finding's `compliance[]` was computed
      // against — stamped so a historical run's verdicts stay reproducible after
      // the rule-pack moves (Cloud stamps its own pack version at ingest).
      engine_crosswalk_version: ENGINE_CROSSWALK_VERSION,
      ...(refactor ? { refactor } : {}),
      // A run on a branch states its gate, so the Cloud's branch card fills for
      // pushes and not only for pull request reviews. A run with a pull request
      // never does: its block would be read as that PR's review.
      ...(prNumber === undefined && branchGate ? { review: branchGate } : {}),
    },
  };
}

/**
 * `run.providers`: the provider versions locked in the checkout's `.terraform.lock.hcl` files,
 * present only when there are some (an absent field reads as "not known", an empty list would read
 * as "none used").
 */
function providersField(): { providers?: RunProvider[] } {
  const providers = runProvidersOf(process.cwd());
  return providers ? { providers } : {};
}

/**
 * The `/report` body of a customer-PR review: the run, its PR and its review
 * block, and no findings — the Cloud records a review against the pull request
 * and must not replace the repository's snapshot or posture with it. The mode
 * is named explicitly: any other mode takes the Cloud's full repository path.
 */
export function buildReviewReportBody(
  review: ReviewBlock,
  model?: string,
  state?: Pick<ToolState, "harness" | "modelSource">,
) {
  const runNumber = Number(runnerEnv.GITHUB_RUN_NUMBER);
  return {
    commit_sha: runnerEnv.GITHUB_SHA || undefined,
    findings: [],
    run: {
      run_number: Number.isInteger(runNumber) ? runNumber : undefined,
      external_run_id: runnerEnv.GITHUB_RUN_ID || undefined,
      mode: "terraformcodereview",
      pr_number: pullRequestNumber(runnerEnv.GITHUB_REF),
      trigger: runnerEnv.GITHUB_EVENT_NAME || undefined,
      model: runModelOf(model),
      ...runDimensionsOf({ ...state, model }),
      ...providersField(),
      status: "success" as const,
      engine_crosswalk_version: ENGINE_CROSSWALK_VERSION,
      review,
    },
  };
}

/** The Cloud's `/report` limits: 4,000,000 bytes as sent (gzipped here), 16,000,000 once decompressed. */
const MAX_REPORT_BYTES = 4_000_000;
const MAX_REPORT_JSON_BYTES = 16_000_000;

/**
 * The `/report` request body: the JSON, gzipped. Throws, naming the size, when the JSON is over
 * what the Cloud accepts decompressed or the gzip is over what it accepts as sent, so an over-size
 * report is refused here in words rather than as a bare 413 from the host.
 */
export function encodeReportBody(body: unknown): Buffer {
  const json = JSON.stringify(body);
  const jsonBytes = Buffer.byteLength(json);
  if (jsonBytes > MAX_REPORT_JSON_BYTES) {
    throw new Error(
      `the report is ${jsonBytes} bytes of JSON, against at most ${MAX_REPORT_JSON_BYTES} that ${PRODUCT_NAME} Cloud takes decompressed; nothing was sent`,
    );
  }
  const gzipped = gzipSync(json);
  if (gzipped.length > MAX_REPORT_BYTES) {
    throw new Error(
      `the report is ${gzipped.length} bytes gzipped, against at most ${MAX_REPORT_BYTES} that ${PRODUCT_NAME} Cloud takes; nothing was sent`,
    );
  }
  return gzipped;
}

/**
 * Best-effort report of this run to ArkWarden Cloud. No-ops (silently) when:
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
  /** the mode the workflow pinned, for a run that never called `select_mode`. */
  pinnedMode?: string | undefined;
}): Promise<void> {
  if (!isBackendConfigured()) return;
  // a customer-PR review reports its scan delta whether or not the agent ran a
  // scan of its own; every other run reports only after one.
  const review = buildReviewBlock(input.toolState);
  if (!review && !scanSessionOf(input.toolState).lastScanConcerns) {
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
    const body = review
      ? buildReviewReportBody(review, input.toolState.model, input.toolState)
      : buildReportBody(input.toolState, input.pinnedMode);

    // One key for this report, generated ONCE and resent on every attempt — that
    // is the whole mechanism. The Cloud recognises the resend and answers from the
    // row the first attempt wrote, so a request that timed out AFTER the server
    // committed is not ingested twice. Generating it per attempt would defeat it,
    // which is why it lives outside the retry callback.
    //
    // Deliberately not `external_run_id`: that is GITHUB_RUN_ID, which two
    // ArkWarden steps in one workflow legitimately share, so it cannot tell a
    // resend apart from a second, genuinely different report.
    const reportKey = randomUUID();

    // Compressed once, here, and resent as-is on every attempt. The Cloud's host rejects a
    // request body over 4.5 MB before the route runs, and a report for a large estate is
    // well past that as plain JSON; gzip brings it back far under. Refusing an over-size
    // body HERE, naming the size, beats a bare 413 from the edge that says nothing useful.
    let payload: Buffer;
    try {
      payload = encodeReportBody(body);
    } catch (error) {
      log.error(`cloud report not sent: ${errorMessage(error)}`);
      return;
    }

    const response = await retry(
      async () => {
        const r = await cloudRequest({
          path: `/api/repo/${input.repo.owner}/${input.repo.name}/report`,
          method: "POST",
          credential,
          headers: {
            "idempotency-key": reportKey,
            "content-type": "application/json",
            "content-encoding": "gzip",
          },
          body: payload,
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
        // A network-class failure (timeout, reset, "fetch failed") carries no status
        // but is the case the key exists for: the server may have committed already.
        shouldRetry: (error) => {
          const status = (error as { status?: number } | null)?.status;
          if (status !== undefined) return status >= 500 || status === 429;
          return isTransientServerError(error) || (error as Error)?.name === "TimeoutError";
        },
      },
    );

    if (!response.ok) {
      // Promoted debug → warning with the response body: a dropped report is the
      // dashboard silently going stale, which is worth a CI line to diagnose.
      const detail = await response.text().catch(() => "(no body)");
      if (response.status === 409) {
        log.warning(
          `cloud report rejected (409): the idempotency key was already used by another repository, so nothing was ingested. ` +
            `This is not retried; re-run the job. Cloud said: ${detail}`,
        );
        return;
      }
      if (response.status === 413) {
        log.error(
          `cloud report rejected (413): the request was too large for ${PRODUCT_NAME} Cloud (${payload.length} bytes gzipped), so nothing was ingested. Cloud said: ${detail}`,
        );
        return;
      }
      log.warning(`cloud report rejected (${response.status}): ${detail}`);
      return;
    }
    log.info(`» reported ${body.findings.length} finding(s) to ${PRODUCT_NAME} Cloud`);
  } catch (error) {
    log.warning(`cloud report failed: ${errorMessage(error)}`);
  }
}
