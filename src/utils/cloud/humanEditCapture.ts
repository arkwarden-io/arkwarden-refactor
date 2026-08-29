/**
 * Human-edit capture — the data flywheel.
 *
 * When a human edits or rejects a Infraweaver remediation PR, the delta between
 * what Infraweaver originally committed and what was actually merged is the single
 * most valuable training/eval signal we can collect: it tells us exactly where a
 * fix was wrong, over-reaching, or stylistically off. This module computes that
 * delta as a structured record AND persists it (when a backend is configured).
 *
 * SCOPE / SEAM: the pure record-building (`computeHumanEditDelta`,
 * `deriveRemediationOutcome`) lives here and is unit-tested. PERSISTENCE
 * (`persistHumanEditRecord`) mirrors the `learnings` seam: it POSTs the record
 * to the open-core backend ONLY when `API_URL` is set — a standalone BYOK run
 * has nowhere to persist, so it no-ops cleanly instead of POSTing into the
 * marketing host. `captureRemediationOutcome` is the single entry point an event
 * handler calls: build → persist.
 *
 * DELIBERATELY UNCALLED — this is where the wiring STOPS, not where it was
 * forgotten. The trigger is the `pull_request` `closed`/`merged` event, and no
 * entry point in this repository can observe it: the Action's `main` step and its
 * `post` step both run inside the run that OPENS the PR, and by the time a human
 * merges or closes that PR this process is long gone. So there is no honest
 * in-repo call site and none is written — a commented-out call on the post step
 * would claim a seam that does not exist there, which is worse than an empty one.
 *
 * WHAT WOULD COMPLETE IT is a caller outside this repository, and the contract it
 * must satisfy is exactly {@link RemediationPrClose}: on the close of a
 * Infraweaver remediation PR — the PR number, whether it merged, the concern
 * id(s) the PR targeted, the unified diff of Infraweaver's OWN first commit, and
 * the unified diff that was actually merged. Given those, this module builds the
 * record and POSTs it to `/api/repo/<owner>/<name>/remediation-outcomes`. It stays
 * here rather than being deleted because the record shape and the delta maths are
 * the durable half of the flywheel; only the trigger is somebody else's.
 */

import { log } from "#app/utils/cli";
import { isBackendConfigured } from "#app/utils/cloud/apiUrl";
import { cloudRequest } from "#app/utils/cloud/cloudClient";

export interface RemediationOutcome {
  /** the concern id(s) the original Infraweaver PR targeted. */
  concernIds: string[];
  /** Infraweaver's original committed patch (unified diff of its commit). */
  originalFixDiff: string;
  /** the patch that was actually merged (HEAD of the PR at merge), unified diff. */
  mergedDiff: string;
  /** how the PR ended. */
  outcome: "merged_clean" | "merged_with_edits" | "rejected";
}

export interface HumanEditRecord {
  concernIds: string[];
  outcome: RemediationOutcome["outcome"];
  /** true when the human changed Infraweaver's fix before merging (or rejected). */
  humanIntervened: boolean;
  /** the lines the human ADDED on top of / instead of Infraweaver's fix. */
  humanAddedLines: string[];
  /** the lines from Infraweaver's original fix the human REMOVED/replaced. */
  removedFromOriginal: string[];
}

/** added (`+`, not `+++`) content lines of a unified diff, sans the leading `+`. */
function addedLines(diff: string): string[] {
  return diff
    .split("\n")
    .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
    .map((l) => l.slice(1));
}

/**
 * The one comparison both public functions are asking about: which added lines
 * are the human's, and which of Infraweaver's did not survive.
 *
 * Classifying the outcome and building the record are two questions about the
 * SAME two added-line sets, and `captureRemediationOutcome` asks them back to
 * back — so computing it once and handing it to both is not an optimisation of
 * one path, it is the removal of a second, identical one. Kept private: the
 * exported surface stays the two diffs in, a verdict/record out.
 */
interface AddedLineDelta {
  /** lines the merged patch added that Infraweaver had not written. */
  humanAddedLines: string[];
  /** lines from Infraweaver's original fix that the merged patch does not carry. */
  removedFromOriginal: string[];
}

function addedLineDelta(originalFixDiff: string, mergedDiff: string): AddedLineDelta {
  const original = addedLines(originalFixDiff);
  const merged = addedLines(mergedDiff);
  const originalSet = new Set(original);
  const mergedSet = new Set(merged);
  return {
    humanAddedLines: merged.filter((l) => !originalSet.has(l)),
    removedFromOriginal: original.filter((l) => !mergedSet.has(l)),
  };
}

/** `merged_clean` exactly when the human's added-line set is Infraweaver's. */
function classifyMerge(delta: AddedLineDelta): RemediationOutcome["outcome"] {
  return delta.humanAddedLines.length > 0 || delta.removedFromOriginal.length > 0
    ? "merged_with_edits"
    : "merged_clean";
}

function buildRecord(
  concernIds: string[],
  outcome: RemediationOutcome["outcome"],
  delta: AddedLineDelta,
): HumanEditRecord {
  return {
    concernIds,
    outcome,
    humanIntervened:
      outcome === "rejected" ||
      (outcome === "merged_with_edits" &&
        (delta.humanAddedLines.length > 0 || delta.removedFromOriginal.length > 0)),
    humanAddedLines: delta.humanAddedLines,
    removedFromOriginal: delta.removedFromOriginal,
  };
}

/**
 * Build the structured human-edit record from a finished remediation PR. Pure:
 * the caller supplies Infraweaver's original diff and the merged diff; this diffs
 * the two added-line sets to isolate what the human changed. `rejected` (PR
 * closed unmerged) is always an intervention; `merged_clean` never is; for a
 * merge, intervention is inferred from whether the merged added-lines differ
 * from Infraweaver's.
 */
export function computeHumanEditDelta(o: RemediationOutcome): HumanEditRecord {
  return buildRecord(o.concernIds, o.outcome, addedLineDelta(o.originalFixDiff, o.mergedDiff));
}

/**
 * Derive the PR outcome from the raw close event: an unmerged close is
 * `rejected`; a merge whose final added-lines differ from Infraweaver's original
 * is `merged_with_edits`; an identical merge is `merged_clean`. Pure — the same
 * added-line comparison `computeHumanEditDelta` uses, lifted so a caller can
 * classify the event before (or without) building the full delta. An unmerged
 * close is settled by the flag alone, so neither diff is parsed for it.
 */
export function deriveRemediationOutcome(
  merged: boolean,
  originalFixDiff: string,
  mergedDiff: string,
): RemediationOutcome["outcome"] {
  if (!merged) return "rejected";
  return classifyMerge(addedLineDelta(originalFixDiff, mergedDiff));
}

/** the input an event handler hands to `captureRemediationOutcome`: the closed
 * remediation PR plus the two diffs needed to compute the human-edit delta. */
export interface RemediationPrClose {
  prNumber: number;
  /** whether the PR was merged (vs closed unmerged → rejected). */
  merged: boolean;
  /** the concern id(s) the original Infraweaver PR targeted. */
  concernIds: string[];
  /** Infraweaver's original committed patch (unified diff of its first commit). */
  originalFixDiff: string;
  /** the patch that was actually merged (HEAD of the PR at merge). */
  mergedDiff: string;
}

/**
 * Persist a built human-edit record to the open-core backend. Best-effort and
 * dormant by default: with no `API_URL` (standalone BYOK) there's nowhere to
 * persist, so it no-ops and reports `{ persisted: false, reason }` rather than
 * POSTing into the marketing host. Mirrors `persistLearnings`. Any network
 * failure is logged, never thrown — capture must never fail a run.
 */
export async function persistHumanEditRecord(params: {
  repo: { owner: string; name: string };
  apiToken: string;
  prNumber: number;
  record: HumanEditRecord;
}): Promise<{ persisted: boolean; reason?: string }> {
  if (!isBackendConfigured()) {
    log.debug("no backend configured (API_URL unset) — skipping human-edit capture persist");
    return { persisted: false, reason: "no_backend" };
  }
  try {
    const response = await cloudRequest({
      path: `/api/repo/${params.repo.owner}/${params.repo.name}/remediation-outcomes`,
      method: "POST",
      credential: params.apiToken,
      json: { pr_number: params.prNumber, ...params.record },
      timeoutMs: 10_000,
    });
    if (!response.ok) {
      const error = await response.text().catch(() => "(no body)");
      log.warning(`human-edit capture persist failed (${response.status}): ${error}`);
      return { persisted: false, reason: `http_${response.status}` };
    }
    log.info(`» human-edit record captured for PR #${params.prNumber} (${params.record.outcome})`);
    return { persisted: true };
  } catch (err) {
    log.warning(
      `human-edit capture persist failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { persisted: false, reason: "error" };
  }
}

/**
 * The single entry point for human-edit capture: classify the close event, build the
 * structured delta, and persist it (no-op without a backend). Returns the record
 * and whether it was persisted, so the caller can log/surface it. Pure parts are
 * separately testable (`deriveRemediationOutcome` / `computeHumanEditDelta`);
 * this composes them over ONE added-line comparison rather than calling both
 * public wrappers and parsing each diff twice for the same answer.
 */
export async function captureRemediationOutcome(params: {
  repo: { owner: string; name: string };
  apiToken: string;
  event: RemediationPrClose;
}): Promise<{ record: HumanEditRecord; persisted: boolean; reason?: string }> {
  const delta = addedLineDelta(params.event.originalFixDiff, params.event.mergedDiff);
  const outcome = params.event.merged ? classifyMerge(delta) : "rejected";
  const record = buildRecord(params.event.concernIds, outcome, delta);
  const result = await persistHumanEditRecord({
    repo: params.repo,
    apiToken: params.apiToken,
    prNumber: params.event.prNumber,
    record,
  });
  return { record, ...result };
}
