/**
 * End-of-run cleanup phases extracted out of `main.ts`. Three shapes:
 *
 *   - `persistRunArtifacts`: best-effort post-review cleanup + summary
 *     persistence. Shared by both the success path and the
 *     error-catch path; idempotent (each step has its own guard against
 *     double-execution).
 *
 *   - `finalizeSuccessRun`: success-only — surfaces harness-side failures
 *     in the progress comment, then calls `persistRunArtifacts`, deletes stranded progress comments, writes the GitHub Actions job
 *     summary, and emits the structured output marker.
 *
 *   - `writeRunErrorOutputs`: error-only — writes the rendered error
 *     summary to the Actions summary tab and mirrors it to the PR
 *     progress comment, then emits the gate outputs the agent's failure
 *     must not erase. The catch path calls this and then
 *     `persistRunArtifacts` separately so the rendered error lands before
 *     the persistence calls, in case the latter throw.
 *
 * All three swallow their own non-fatal errors (`log.debug` or empty
 * `catch {}`) so a cleanup failure can't flip an already-decided run
 * outcome.
 */

import { unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import * as core from "@actions/core";
import { writeHarnessFile } from "@arkwarden/sandbox/seal";
import { describeDispatchTally, formatDispatchSummary } from "#app/agents/dispatchMetrics";
import type { AgentResult } from "#app/agents/shared";
import { PRODUCT_NAME, SARIF_FILE } from "#app/brand";
import { GitHubClient } from "#app/host/github/client";
import { deleteProgressComment } from "#app/mcp/comment";
import { requiredControlViolations } from "#app/mcp/crosswalk";
import { draftUnplannedPullRequests, reapplyRequiredPrLabels } from "#app/mcp/guardrails";
import { deleteOrphanedBranches } from "#app/mcp/guardrails/orphanBranches";
import { prRefusalSummary } from "#app/mcp/guardrails/prRefusal";
import { shellNetworkSummary } from "#app/mcp/networkSummary";
import type { ToolContext } from "#app/mcp/server";
import { deltaVerdict, renderDeltaSummary } from "#app/mcp/terraform/deltaSummary";
import { concernsForEgress } from "#app/mcp/terraform/egressRedaction";
import { POLICY_GATE_UNEVALUATED, type PolicyGateResult } from "#app/mcp/terraform/policyGate";
import { gateNotVerified, type ScanSession, scanSessionOf } from "#app/mcp/terraform/scanSession";
import { buildSarifReport, type Concern, evaluateGate, lineageKeyOf } from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import { formatUsageSummary, log, writeSummary } from "#app/utils/cli";
import { reportToCloud } from "#app/utils/cloud/cloudReport";
import { cloudScopeNotice } from "#app/utils/cloud/runContext";
import { publishSignedEvidence } from "#app/utils/evidence/publishEvidence";
import { reportErrorToComment } from "#app/utils/github/errorReport";
import { persistSummary } from "#app/utils/github/prSummary";
import { postReviewCleanup } from "#app/utils/github/reviewCleanup";
import { runnerEnv } from "#app/utils/processEnv";
import { redactSecrets } from "#app/utils/redact";
import {
  COUNTS_ONLY_NOTE,
  emitFindingAnnotations,
  emitPolicyAnnotations,
  findingDetailsShown,
  introducedDetailsShown,
} from "#app/utils/run/findingDetails";
import {
  annotatesGateFindings,
  type FindingsPresentation,
  findingsPresentationOf,
  scanWasNotSetUp,
} from "#app/utils/run/findingsPresentation";
import { optionalStepFits } from "#app/utils/run/jobDeadline";
import { type RenderedRunError, renderRunError } from "#app/utils/run/runErrorRenderer";

/**
 * Whether an optional step may start, given what is left of the job (the finalisation
 * budget of `utils/run/jobDeadline`). The steps that tell the user what happened (the error
 * body, the PR comment, the job summary, the outputs) never ask; the ones that only feed
 * Cloud or later runs do, and are skipped, with a line in the log, once the budget is spent.
 */
function budgetFor(toolState: ToolState, step: string): boolean {
  if (optionalStepFits(toolState.jobEndsAtMs, Date.now())) return true;
  log.warning(`» skipping ${step}: too little of the job's time limit is left to start it`);
  return false;
}

/**
 * Best-effort cleanup shared by both run-end paths:
 *   1. post-review cleanup (mark the submitted review in Cloud), when the budget has room
 *   2. persist the agent-edited PR summary tmpfile
 *
 * Each step is idempotent and swallows its own errors. Safe to call from
 * both `main()`'s success path and its catch path.
 */
export async function persistRunArtifacts(toolContext: ToolContext): Promise<void> {
  // an escalation found after a PR was opened (a later plan, a verify) still reaches its labels
  await reapplyRequiredPrLabels(toolContext).catch((error) => {
    log.warning(`» could not apply the labels the run's evidence requires: ${error}`);
  });
  // a pull request opened ready whose tree was pushed or edited after its plan goes back to draft
  await draftUnplannedPullRequests(toolContext).catch((error) => {
    log.warning(`» ${error}`);
  });
  // a branch pushed before the run stopped, with no pull request to carry it, would block the next run
  await deleteOrphanedBranches(toolContext).catch((error) => {
    log.warning(`» ${error}`);
  });
  if (budgetFor(toolContext.toolState, "marking the review as submitted in Cloud")) {
    await postReviewCleanup(toolContext).catch((error) => {
      log.debug(`post-review cleanup failed: ${error}`);
    });
  }
  await persistSummary(toolContext);
}

/**
 * Run the success-path cleanup waterfall:
 *
 *   1. when the harness returned `success=false` (e.g. unsubmitted-review
 *      gate exhausted retries), render via
 *      `renderRunError` and surface the error in BOTH the progress comment
 *      (rendered.comment) and the Actions job summary (rendered.summary,
 *      prepended below in step 4) — same classifier as the catch path so
 *      the user sees it instead of a deleted-comment void / empty summary
 *      tab. this comes first so the failure is reported before step 2
 *   2. shared best-effort cleanup via `persistRunArtifacts`
 *   3. when the run succeeded, some write landed (`wasUpdated`), but the
 *      progress comment was never finalized via `report_progress`, delete
 *      the stranded comment (abandoned checklist, or a substantive artifact
 *      written via another MCP write tool that skipped report_progress). a
 *      run where NO write landed keeps its comment for handleAgentResult to
 *      salvage into — see the `wasUpdated` guard below and #868
 *   4. write the GitHub Actions step summary (best-effort — a write
 *      failure must not throw past this point because we'd hit the outer
 *      catch and clobber any progress comment we just wrote)
 *   5. emit the structured output marker for tests + workflow consumers
 */
export async function finalizeSuccessRun(input: {
  toolContext: ToolContext;
  toolState: ToolState;
  result: AgentResult;
  repo: { owner: string; name: string };
  /** ArkWarden Cloud org token (the `api_token` input). When set, the run's
   *  findings/posture are reported to Cloud (best-effort). */
  cloudApiToken?: string | undefined;
}): Promise<void> {
  // shared rendering for the !success branch — same classifier as the
  // outer catch path (BillingError reclassify → hang → BYOK billing →
  // api-key → generic), so a harness-returned `{success: false}` lands an
  // actionable error block in the job summary alongside the matching body
  // in the progress comment. hang and generic get the `### ❌ ArkWarden
  // failed` H3 banner; BillingError, BYOK billing, and api-key render
  // their own provider-specific framing (no banner). renders once; reused
  // for both surfaces below.
  const rendered = !input.result.success
    ? renderRunError({
        errorMessage: input.result.error || "agent run failed",
        repo: input.repo,
        agentDiagnostic: input.toolState.agentDiagnostic,
      })
    : null;

  // `createIfMissing: true` is load-bearing for silent triggers
  // (IncrementalReview / pull_request_synchronize / auto-label) that have
  // no progress comment to update — without it, terminal failures like
  // BYOK billing exhaustion land only in the GH job summary, which most
  // users never open. `reportErrorToComment` no-ops when both progress
  // comment AND issue context are absent. see #835.
  if (rendered) {
    await reportErrorToComment({
      toolState: input.toolState,
      error: rendered.comment,
      createIfMissing: true,
    }).catch((error) => {
      log.debug(`failure error report failed: ${error}`);
    });
  }

  // after the failure comment: what tells the user the run failed goes first, so a job
  // cancelled at its limit during the slower persistence calls has already said so
  await persistRunArtifacts(input.toolContext);

  // create_pull_request_review owns its own deletion (see mcp/review.ts), so
  // progressComment is already null by the time we get here for that path.
  // uses finalSummaryWritten (not todoTracker.enabled or wasUpdated) so
  // cleanup survives API failures in report_progress where cancel() ran but
  // the write didn't succeed, and isn't fooled by writes to *other* artifacts.
  //
  // the extra `wasUpdated` guard preserves the comment when NO write landed at
  // all: that's the case handleAgentResult salvages (raw-text answer / failed
  // report_progress) by writing the agent's result into this very comment, or
  // — when there's nothing to salvage — reports the failure into it. deleting
  // here would strand the user with a vanished "Leaping into action" comment
  // and a no-op error report (see #868).
  //
  // the `answerCommentPosted` clause handles the inverse: when the agent posted a
  // standalone answer comment on the run's OWN target (create_issue_comment) AND
  // finalized report_progress, the progress comment is redundant chrome duplicating
  // the answer — delete it so the run leaves a single clean comment (the answer also
  // notifies subscribers, which an in-place edit would not).
  if (
    input.result.success &&
    input.toolState.progressComment &&
    input.toolState.wasUpdated &&
    (!input.toolState.finalSummaryWritten || input.toolState.answerCommentPosted)
  ) {
    await deleteProgressComment(input.toolContext).catch((error) => {
      log.debug(`stranded progress comment cleanup failed: ${error}`);
    });
  }

  try {
    const usageSummary = formatUsageSummary(input.toolState.usageEntries);
    // the specialist-routing watch (agents/dispatchMetrics.ts). rendered beside
    // the usage table because the question it answers — "did hypothesis-coverage
    // routing change what a run costs?" — is only answerable by comparing two
    // runs, and this is where a human already looks to compare them.
    const dispatchTally = input.toolState.dispatchMetrics.tally();
    const dispatchLine = describeDispatchTally(dispatchTally);
    if (dispatchLine) log.info(dispatchLine);
    const dispatchSummary = formatDispatchSummary(dispatchTally);
    const body = input.toolState.lastProgressBody || input.result.output;
    // a customer-PR review: the scan delta the gate judged, beside the agent's own account.
    const delta = scanSessionOf(input.toolState).gateDelta;
    const deltaSummary = delta
      ? renderDeltaSummary({
          delta,
          verdict: deltaVerdict(delta, input.toolContext.payload.requiredControls ?? []),
          notVerified: gateNotVerified(scanSessionOf(input.toolState)),
          heading: `${PRODUCT_NAME} Terraform review — scan delta`,
          // the delta names only what the pull request introduced (`details`)
          ...(introducedDetailsShown(input.toolState) ? {} : { countsOnly: COUNTS_ONLY_NOTE }),
        })
      : undefined;
    // what the sandboxed shell was refused, so the repo can allow-list it (SEC-06).
    const shellNetwork = shellNetworkSummary();
    const parts = [
      rendered?.summary,
      cloudScopeNotice(),
      body,
      deltaSummary,
      usageSummary,
      dispatchSummary,
      prRefusalSummary(input.toolState),
      shellNetwork,
    ].filter(Boolean);
    if (parts.length > 0) {
      await writeSummary(parts.join("\n\n"));
    }
  } catch (error) {
    log.debug(`job summary write failed: ${error}`);
  }

  if (input.toolState.output) {
    // deliberate marker line from trusted code: the log sink neutralises a leading `::`, so go direct
    core.info(`::arkwarden-output::${Buffer.from(input.toolState.output).toString("base64")}`);
    core.setOutput("result", input.toolState.output);
  }

  await emitPullRequestsOutput(input.toolState, input.toolContext);
  await emitGateOutputs(
    input.toolState,
    input.toolContext.payload.requiredControls ?? [],
    findingsPresentationOf(input.toolContext.payload, input.toolState),
  );

  // best-effort report to ArkWarden Cloud (no-ops without an org token /
  // configured backend / a scan). reportToCloud swallows its own errors; the
  // extra catch is belt-and-suspenders so a finalize step can't flip the run.
  if (budgetFor(input.toolState, "the report to Cloud")) {
    await reportToCloud({
      toolState: input.toolState,
      repo: input.repo,
      apiToken: input.cloudApiToken,
      pinnedMode: input.toolContext.payload.mode,
    }).catch((error) => {
      log.debug(`cloud report failed: ${error}`);
    });
  }

  // the evidence the emit tools wrote, signed and uploaded (opt-in, best-effort); after the
  // report, so the run it belongs to is already on the Cloud
  if (budgetFor(input.toolState, "the signed evidence upload")) {
    await publishSignedEvidence({
      toolState: input.toolState,
      apiToken: input.cloudApiToken,
    }).catch((error) => {
      log.debug(`signed evidence upload failed: ${error}`);
    });
  }
}

/**
 * The end of a run that stopped before any agent started (a skipped or a
 * scan-only review): its job summary, then the gate outputs. Best-effort like
 * every finalize step.
 */
export async function finalizeWithoutAgent(input: {
  toolState: ToolState;
  requiredControls: string[];
  summary: string;
  /**
   * The PR changes no Terraform, so it introduces nothing the gate could fail
   * on. Said out loud as a `pass`, not left unset: a required check that waits
   * for this output would otherwise hold every docs-only PR forever.
   */
  noTerraformChanged?: boolean;
  /** which findings are annotated (`show_findings`); unset annotates as `auto` with no mode. */
  presentation?: FindingsPresentation;
}): Promise<void> {
  try {
    await writeSummary([input.summary, cloudScopeNotice()].filter(Boolean).join("\n\n"));
  } catch (error) {
    log.debug(`job summary write failed: ${error}`);
  }
  await emitPullRequestsOutput(input.toolState);
  await emitGateOutputs(input.toolState, input.requiredControls, input.presentation);
  if (input.noTerraformChanged && !scanSessionOf(input.toolState).gateConcerns) {
    core.setOutput("findings-new-count", "0");
    core.setOutput("findings-gate", "pass");
  }
}

/** runs whose `pull-requests` output was already set. */
const pullRequestsEmitted = new WeakSet<ToolState>();

/**
 * The `pull-requests` output: a JSON array of the pull requests this run opened, each
 * `{ number, head_ref, head_sha }` (`head_sha` is null when the host does not say), `[]`
 * when it opened none. A verdict job reads it to judge the exact commit a pull request
 * stands on, never a branch name. When the run reached its end with a tool context, each head
 * is read again, because the agent may have pushed since the pull request opened; a head that
 * cannot be read keeps the one recorded at opening. Once per run, best-effort.
 */
async function emitPullRequestsOutput(
  toolState: ToolState,
  toolContext?: ToolContext,
): Promise<void> {
  if (pullRequestsEmitted.has(toolState)) return;
  pullRequestsEmitted.add(toolState);
  try {
    const entries: { number: number; head_ref: string; head_sha: string | null }[] = [];
    for (const [number, head] of toolState.createdPullRequestHeads ?? []) {
      let { headRef, headSha } = head;
      if (toolContext) {
        try {
          const now = await new GitHubClient(toolContext.octokit, toolContext.repo).getPullRequest(
            number,
          );
          headRef = now.headRef || headRef;
          headSha = now.headSha ?? headSha;
        } catch (error) {
          log.debug(`could not read the head of pull request #${number}: ${error}`);
        }
      }
      entries.push({ number, head_ref: headRef, head_sha: headSha ?? null });
    }
    core.setOutput("pull-requests", JSON.stringify(entries.sort((a, b) => a.number - b.number)));
  } catch (error) {
    log.debug(`pull-requests output failed: ${error}`);
  }
}

/** runs whose gate outputs were already emitted — a throw after the success
 *  path emitted them reaches the catch path, which must not annotate twice. */
const gateOutputsEmitted = new WeakSet<ToolState>();

/** why a findings gate that never saw the org's Cloud policy cannot pass. */
const ORG_POLICY_NOT_APPLIED =
  "the org's Cloud policy (required controls, approved rules) was not applied to this run";

/**
 * The findings-* and policy-* outputs. Both verdicts are decided before the
 * agent starts, so they are emitted on the success AND the catch path: an agent
 * that throws must not turn a computed `fail` into an unset output. Once per run.
 */
async function emitGateOutputs(
  toolState: ToolState,
  requiredControls: string[],
  presentation: FindingsPresentation = {},
): Promise<void> {
  if (gateOutputsEmitted.has(toolState)) return;
  gateOutputsEmitted.add(toolState);
  await emitFindingsOutputs(toolState, requiredControls, presentation);
  emitPolicyOutputs(toolState);
}

/**
 * What makes a findings gate that would pass inconclusive: the scan's coverage gaps, then the
 * org's Cloud policy when it never arrived. `counted`: as a surface that counts findings says them
 * (a public repository's), where a gap that names a finding is counted instead.
 */
function findingsGateGaps(session: ScanSession, counted: boolean): string[] {
  const coverage = session.gateCoverage;
  return [
    ...((counted ? coverage?.counted : undefined) ?? coverage?.gaps ?? []),
    ...(session.policyRules === null ? [ORG_POLICY_NOT_APPLIED] : []),
  ];
}

/**
 * when the engine's gate scan ran this run (`captureGateScan` populated
 * `gateConcerns`), expose its concern set to downstream workflow steps: the
 * `findings-count` / `findings-gate` / `findings-sarif-path` action outputs, plus a
 * safety-net SARIF write so modes that don't prompt the agent to call
 * `terraform_emit_sarif` (Review) — or a Remediate run where the agent skipped
 * that optional step — still surface a Code-Scanning artifact.
 *
 * The SARIF is always the gate's, built with the canonical `buildSarifReport`
 * (the same builder `terraform_emit_sarif` uses, so there is one SARIF format).
 * An agent-emitted SARIF at a custom path is left in place for whoever asked
 * for it, but the output never points at it.
 *
 * Unset outputs when no scan applied; `inconclusive` when the scan crashed; `0` + a results-free SARIF when the scan was
 * clean — so a workflow gate can distinguish "clean scan" from "not scanned".
 * Best-effort like every other finalize step: an emit failure must not flip the
 * run outcome.
 */
async function emitFindingsOutputs(
  toolState: ToolState,
  requiredControls: string[],
  presentation: FindingsPresentation,
): Promise<void> {
  const session = scanSessionOf(toolState);
  // never lastScanConcerns: the agent picks that set's threshold and scope, and
  // may have scanned an edited tree — see ScanSession.gateConcerns.
  const concerns = session.gateConcerns;
  if (!concerns) {
    // no scan result because the scan crashed: the gate is inconclusive, not unset.
    // (Unset still means no scan applied to this run.)
    if (session.gateInconclusive) {
      core.setOutput("findings-gate", "inconclusive");
      core.warning(
        `findings-gate is Not verified, not a pass: ${redactSecrets(listReasons(session.gateInconclusive))}.`,
        { title: "findings gate Not verified" },
      );
    }
    return;
  }
  const active = concerns.filter((c) => !c.suppression);
  const suppressed = concerns.length - active.length;
  const tail = suppressed ? ` (${suppressed} suppressed)` : "";
  const workspace = runnerEnv.GITHUB_WORKSPACE ?? process.cwd();
  try {
    core.setOutput("findings-count", String(active.length));

    // 2c gate: fail the check only on NEW findings (vs a committed baseline) at or
    // above High. With no baseline file present, every active concern is "new", so
    // this is a plain High/Critical gate. Suppressed concerns are already excluded.
    // resolved with the gate scan, before the agent ran; absent → no baseline,
    // so every active concern is new (the strict reading).
    const baseline = session.gateBaseline ?? { keys: null };
    // A reviewed PR is judged on what it introduced against its own base, which
    // is what "new" means for a PR; the committed baseline answers the same
    // question for a run with no base to compare against.
    const delta = session.gateDelta;
    const judged = delta ? delta.introduced.map((f) => f.concern) : active;
    if (baseline.note && !delta) log.warning(`» gate: ${baseline.note}`);
    // the baseline names each finding's enclosing resource as well, so a finding is looked up by
    // the key the gate scan made for it
    const lineage = session.gateLineage;
    const lineageOf = (c: Concern) => lineage?.get(c.id) ?? lineageKeyOf(c, null);
    const gate = delta
      ? evaluateGate(judged, null)
      : evaluateGate(active, baseline.keys, undefined, lineageOf);

    // Required-controls policy: any OPEN finding mapping to a control the operator
    // marked required fails the gate REGARDLESS of severity (binds the compliance
    // crosswalk to the gate). Empty list → no-op.
    const requiredViolations = requiredControlViolations(judged, requiredControls);
    const pass = gate.pass && requiredViolations.length === 0;

    core.setOutput("findings-new-count", String(gate.newConcerns.length));
    session.gateNewConcerns = gate.newConcerns;
    core.setOutput("findings-required-count", String(requiredViolations.length));
    // A scan that could not look at everything cannot vouch for a pass: findings
    // a scanner never examined are not absent. A FAIL stands (what was found is
    // real); only the pass becomes "inconclusive", the verdict the policy gate
    // already uses, and the Cloud report records it as not evaluated.
    // The org's required controls and approved rules are part of what a pass vouches for
    // (`policyRules` is null only when the Cloud is configured but its policy did not
    // arrive: no credential on a fork PR, an auth refusal, a 5xx). They were judged as an
    // empty list, so a pass without them is not a pass, whatever `block_on_inconclusive` says.
    const gaps = findingsGateGaps(session, false);
    const verdict = !pass ? "fail" : gaps.length > 0 ? "inconclusive" : "pass";
    core.setOutput("findings-gate", verdict);
    if (verdict !== "inconclusive") session.gateVerdict = verdict;
    if (verdict === "inconclusive") {
      session.gateInconclusive = gaps;
      // a required control or a module from outside this repo is judged by the scanners, so a run
      // with either warns even when no scanner was set up
      const scanExpected =
        requiredControls.length > 0 ||
        session.refactorProposedUnproven ||
        session.refactorReviewedPlan;
      if (!scanExpected && scanWasNotSetUp(presentation, gaps)) {
        core.notice(
          "Trivy and Checkov are not installed, so their security checks did not run and " +
            "findings-gate is inconclusive. Install both to have the code checked.",
          { title: "Security scanners not installed" },
        );
      } else {
        // on a public repository a gap that names a finding is counted (`details`)
        const said = findingsGateGaps(session, !findingDetailsShown(toolState)).join("; ");
        log.warning(`» gate: Not verified — ${said}`);
        core.warning(
          `findings-gate is Not verified, not a pass: the scan did not cover everything (${said}).`,
          { title: "findings gate Not verified" },
        );
      }
    }
    if (!gate.pass) {
      const base = delta ? " introduced by this PR" : gate.hasBaseline ? " above the baseline" : "";
      log.info(`» gate: FAIL — ${gate.gating.length} new high/critical finding(s)${base}`);
    }
    if (requiredViolations.length > 0) {
      log.info(
        `» gate: FAIL — ${requiredViolations.length} open finding(s) on a required control (any severity)`,
      );
    }

    // PR inline annotations: a new high/critical OR a required-control violation →
    // error, everything else active → warning. Surfaces findings on the "Files
    // changed" view + the check summary. `show_findings` decides whether they are
    // written (a tidy mode skips the backlog); `details` whether they name the findings or
    // count them: what a base comparison shows the change introduced is named under
    // `auto` on a public repository too, the backlog is not. Nothing above or below
    // depends on either.
    if (annotatesGateFindings(presentation, delta !== undefined)) {
      const gatingIds = new Set([...gate.gating, ...requiredViolations].map((c) => c.id));
      emitFindingAnnotations(toolState, judged, gatingIds, delta !== undefined);
    }
    // ALWAYS the gate's own SARIF: an agent-emitted one reflects the agent's
    // threshold and possibly-edited tree, and the output must not move with it.
    // An agent file at another path is left alone; one at this path is replaced.
    const sarifPath = join(workspace, SARIF_FILE);
    if (session.emittedSarifPath && resolve(session.emittedSarifPath) === resolve(sarifPath)) {
      log.info(`» findings output: replacing the agent-emitted ${SARIF_FILE} with the gate's`);
    }
    const report = buildSarifReport(concernsForEgress(concerns), {
      ...(lineage ? { lineageOf } : {}),
      ...(session.gateResolved ? { resolved: session.gateResolved } : {}),
    });
    if (writeGateSarif(sarifPath, `${JSON.stringify(report, null, 2)}\n`, workspace)) {
      core.setOutput("findings-sarif-path", sarifPath);
      log.info(`» findings output: ${active.length} concern(s)${tail}, SARIF at ${sarifPath}`);
    }
  } catch (error) {
    log.debug(`findings output emit failed: ${error}`);
  }
}

/**
 * Write the gate's SARIF to `path` in the workspace and say whether the harness's own bytes are
 * there. The workspace is shell-writable, so the write never follows a link at the path; when it
 * is refused (a planted link, a hardlinked file, anything that is not a plain file), the entry is
 * removed (`unlink` never follows a link) and the file is created afresh. If it still cannot be
 * written the output is NOT set, so nothing downstream reads whatever the agent left at the path,
 * and a warning says so.
 */
function writeGateSarif(path: string, content: string, workspace: string): boolean {
  try {
    writeHarnessFile(path, content, 0o644, workspace);
    return true;
  } catch {
    // fall through: replace whatever is there
  }
  try {
    unlinkSync(path);
  } catch {
    // nothing there, or not removable: the retry below decides
  }
  try {
    writeHarnessFile(path, content, 0o644, workspace);
    return true;
  } catch (error) {
    core.warning(
      `could not write the gate's SARIF to ${path} (${error instanceof Error ? error.message : String(error)}); the findings-sarif-path output is not set, and any file already at that path is not the gate's.`,
      { title: "findings SARIF not written" },
    );
    return false;
  }
}

/**
 * Expose the engine's policy verdict (`capturePolicyGate`): `policy-gate`
 * (pass | fail | inconclusive) plus the violation and inconclusive counts, with
 * an error annotation per violation that has a location. Unset when the run has
 * neither approved Cloud rules nor a Rego policy directory. Best-effort, like
 * every finalize step.
 */
function emitPolicyOutputs(toolState: ToolState): void {
  const gate = scanSessionOf(toolState).policyGate;
  if (!gate) return;
  try {
    core.setOutput("policy-gate", gate.verdict);
    core.setOutput("policy-violations", String(gate.violations.length));
    core.setOutput("policy-inconclusive", String(gate.inconclusive.length));
    emitPolicyAnnotations(toolState, gate.violations);
  } catch (error) {
    log.debug(`policy output emit failed: ${error}`);
  }
}

/**
 * why a policy gate that is "inconclusive" could not judge, from its own records. With `named`
 * false (a public repository's run, `details`) the rule and resource pairs it could not judge are
 * counted; why the gate itself could not run, and why the repo policy was skipped, name no
 * finding and stay.
 */
function policyInconclusiveReasons(gate: PolicyGateResult, named: boolean): string[] {
  const judged = gate.inconclusive.filter((o) => o.rule_id !== POLICY_GATE_UNEVALUATED);
  const reasons = named
    ? gate.inconclusive.map((o) => `${o.rule_id} on ${o.resource}: ${o.reason}`)
    : [
        ...gate.inconclusive.filter((o) => !judged.includes(o)).map((o) => o.reason),
        ...(judged.length > 0
          ? [
              `${judged.length} policy ${judged.length === 1 ? "check" : "checks"} could not be judged`,
            ]
          : []),
      ];
  if (gate.repo && "skipped" in gate.repo) reasons.push(`repo policy: ${gate.repo.skipped}`);
  return reasons.length > 0 ? reasons : ["the repo policy could not be read from the base branch"];
}

/** the most reasons a failure message lists before it counts the rest. */
const INCONCLUSIVE_REASONS_SHOWN = 5;

function listReasons(reasons: string[]): string {
  const shown = reasons.slice(0, INCONCLUSIVE_REASONS_SHOWN).join("; ");
  const more = reasons.length - INCONCLUSIVE_REASONS_SHOWN;
  return more > 0 ? `${shown}; and ${more} more` : shown;
}

/**
 * `block_on_inconclusive`: the error that fails the step when `findings-gate` or
 * `policy-gate` ended `inconclusive` — a gate that could not look at everything is
 * not a pass, and neither is a run whose Cloud policy never arrived. Undefined (the step
 * stands) when the input is off, when neither gate is inconclusive and the Cloud policy was
 * applied, or when either gate FAILED: the Action never fails the step on a `fail` (it sets the output and the workflow decides), and this input does not
 * change that. Names what did not run, from the gate's own gaps and reasons. On a public
 * repository (`details`) it counts what would name a finding (a rule, a resource, a file and
 * line) and says why: the message is the step's failure, which anyone can read there.
 */
export function inconclusiveGateFailure(
  toolState: ToolState,
  enabled: boolean,
): string | undefined {
  if (!enabled) return undefined;
  const session = scanSessionOf(toolState);
  if (session.gateVerdict === "fail" || session.policyGate?.verdict === "fail") return undefined;
  const { parts, counted } = inconclusiveParts(session, findingDetailsShown(toolState));
  if (parts.length === 0) return undefined;
  const message =
    `block_on_inconclusive: ${parts.join("; ")}. A Not verified gate is not a pass.` +
    (counted ? ` ${COUNTS_ONLY_NOTE}` : "");
  return redactSecrets(message);
}

/**
 * The parts of {@link inconclusiveGateFailure}'s message. With `named` false a reason that names
 * a finding is counted, and `counted` says whether any was.
 */
function inconclusiveParts(
  session: ScanSession,
  named: boolean,
): { parts: string[]; counted: boolean } {
  const policy = session.policyGate;
  const parts: string[] = [];
  let counted = false;
  if (session.gateInconclusive) {
    // from the gaps of a scan that ran; a scan that crashed (no concerns) has only its error
    const reasons =
      named || !session.gateConcerns ? session.gateInconclusive : findingsGateGaps(session, true);
    counted ||= reasons.join("\n") !== session.gateInconclusive.join("\n");
    parts.push(`findings-gate is Not verified (${listReasons(reasons)})`);
  }
  if (policy?.verdict === "inconclusive") {
    counted ||= !named && policy.inconclusive.some((o) => o.rule_id !== POLICY_GATE_UNEVALUATED);
    parts.push(
      `policy-gate is Not verified (${listReasons(policyInconclusiveReasons(policy, named))})`,
    );
  }
  // the org's required controls are not part of either gate's own record: when the Cloud's
  // policy never arrived they were judged as an empty list, which is not a pass either
  if (cloudScopeNotice()) {
    parts.push("the org's Cloud policy (required controls, approved rules) was not applied");
  }
  return { parts, counted };
}

/**
 * Write the rendered error to the GitHub Actions job summary tab + mirror
 * to the PR progress comment when one exists. Catch path only.
 *
 * `lastProgressBody` and the usage table are appended to the summary so the
 * partial work the agent did before failing isn't lost.
 *
 * `createIfMissing: true` is symmetric with `finalizeSuccessRun` — silent
 * triggers (IncrementalReview / pull_request_synchronize / auto-label) that
 * throw past `finalizeSuccessRun` (e.g. timeout race kills the agent
 * mid-billing-exhausted-retry) reach this catch path with no progress
 * comment to update, and without `createIfMissing` the terminal error
 * lands only in the GH job summary that most users never open. see #835.
 *
 * The findings-* and policy-* outputs are emitted here too (see
 * `emitGateOutputs`); both steps swallow their own errors.
 */
export async function writeRunErrorOutputs(input: {
  rendered: RenderedRunError;
  toolState: ToolState;
  /** the run's `required_controls`, which the findings gate applies. */
  requiredControls?: string[] | undefined;
  /** which findings are annotated (`show_findings`); unset annotates as `auto` with no mode. */
  presentation?: FindingsPresentation;
}): Promise<void> {
  try {
    const usageSummary = formatUsageSummary(input.toolState.usageEntries);
    // a failed run's dispatch cost is exactly as informative as a successful
    // one's — arguably more, since over-dispatch is a plausible cause of the
    // timeout that got it here.
    const dispatchSummary = formatDispatchSummary(input.toolState.dispatchMetrics.tally());
    const parts = [
      input.rendered.summary,
      cloudScopeNotice(),
      input.toolState.lastProgressBody,
      usageSummary,
      dispatchSummary,
      prRefusalSummary(input.toolState),
      shellNetworkSummary(),
    ].filter(Boolean);
    await writeSummary(parts.join("\n\n"));
  } catch {}

  try {
    await reportErrorToComment({
      toolState: input.toolState,
      error: input.rendered.comment,
      createIfMissing: true,
    });
  } catch {
    // error reporting failed, but don't let it mask the original error
  }

  await emitPullRequestsOutput(input.toolState);
  await emitGateOutputs(input.toolState, input.requiredControls ?? [], input.presentation);
}
