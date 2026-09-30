import { PRODUCT_NAME } from "#app/brand";
import type { LocalToolContext } from "#app/mcp/localContext";
import { deltaVerdict, renderDeltaSummary } from "#app/mcp/terraform/deltaSummary";
import { captureGateScan } from "#app/mcp/terraform/gateScan";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { run } from "#app/mcp/terraform/subprocess";
import { isTerraformFile } from "#app/mcp/terraform/types";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import type { ResolvedPayload } from "#app/utils/config/payload";
import type { PullRequestRunContext } from "#app/utils/github/pullRequestEvent";
import type { MainResult } from "#app/utils/run/run";
import { finalizeWithoutAgent } from "#app/utils/run/runLifecycle";
import { createTempDirectory } from "#app/utils/setup/setup";

/** The mode that reviews a human's Terraform pull request. */
export const TERRAFORM_REVIEW_MODE = "TerraformCodeReview";

/**
 * How a pinned Terraform review of a native `pull_request` run proceeds, decided
 * before any credential is minted or any model called.
 *
 * - `skip` — a draft (the `ready_for_review` event reviews it later) or a diff
 *   with no Terraform in it: nothing to review, nothing to spend.
 * - `scan-only` — a fork. Its token is read-only and its secrets are withheld,
 *   and its content is the least trusted the engine sees, so it gets the scan
 *   delta as annotations and a job summary and no model runs at all.
 * - `review` — scan the base and head, then run the review agent.
 * - `none` — not a pinned review of a native PR run; the run proceeds as ever.
 */
export type ReviewEntry =
  | { kind: "none" }
  | { kind: "skip"; pr: PullRequestRunContext; reason: string }
  | { kind: "scan-only"; pr: PullRequestRunContext }
  | { kind: "review"; pr: PullRequestRunContext };

/** Terraform the review covers: configuration, variables and the lock file. */
export function isReviewedTerraformFile(path: string): boolean {
  const f = path.toLowerCase();
  return (
    isTerraformFile(f) ||
    f.endsWith(".tf.json") ||
    f.endsWith(".tfvars.json") ||
    f === ".terraform.lock.hcl" ||
    f.endsWith("/.terraform.lock.hcl")
  );
}

/**
 * Files the PR changed, relative to the repo root; null when the base commit is
 * not in the clone, which is never read as "no Terraform".
 */
export function changedPullRequestFiles(cwd: string, baseSha: string): string[] | null {
  const mergeBase = run("git", ["merge-base", baseSha, "HEAD"], cwd);
  if (mergeBase.status !== 0 || !mergeBase.stdout.trim()) return null;
  const diff = run("git", ["diff", "--name-only", mergeBase.stdout.trim(), "HEAD"], cwd);
  if (diff.status !== 0) return null;
  return diff.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

export function classifyReviewEntry(
  payload: Pick<ResolvedPayload, "mode" | "pullRequest" | "cwd">,
  changedFiles: (cwd: string, baseSha: string) => string[] | null = changedPullRequestFiles,
): ReviewEntry {
  const pr = payload.pullRequest;
  if (payload.mode !== TERRAFORM_REVIEW_MODE || !pr) return { kind: "none" };
  if (pr.draft) {
    return {
      kind: "skip",
      pr,
      reason: "the pull request is a draft — it is reviewed once it is marked ready for review",
    };
  }
  const changed = changedFiles(payload.cwd ?? process.cwd(), pr.baseSha);
  if (changed && !changed.some(isReviewedTerraformFile)) {
    return { kind: "skip", pr, reason: "the pull request changes no Terraform" };
  }
  if (pr.fork) return { kind: "scan-only", pr };
  return { kind: "review", pr };
}

/**
 * Finish a review run that needs no agent. A skip writes one line; a fork scans
 * its base and head and reports the delta — annotations on the introduced
 * findings, the job summary, the gate — with no credential minted and no model
 * called.
 */
export async function runReviewWithoutAgent(
  entry: Extract<ReviewEntry, { kind: "skip" | "scan-only" }>,
  input: { payload: ResolvedPayload; toolState: ToolState },
): Promise<MainResult> {
  const requiredControls = input.payload.requiredControls ?? [];
  if (entry.kind === "skip") {
    log.info(`» ${TERRAFORM_REVIEW_MODE}: skipped — ${entry.reason}`);
    await finalizeWithoutAgent({
      toolState: input.toolState,
      requiredControls,
      summary: `## ${PRODUCT_NAME} Terraform review\n\nNot reviewed: ${entry.reason}.`,
    });
    return { success: true };
  }

  log.info(`» ${TERRAFORM_REVIEW_MODE}: fork pull request — scanning only, no model runs`);
  const ctx = {
    payload: input.payload,
    toolState: input.toolState,
    tmpdir: createTempDirectory(),
  } as LocalToolContext;
  await captureGateScan(ctx, undefined, entry.pr);
  const session = scanSessionOf(input.toolState);
  const note =
    "This pull request comes from a fork, so no model ran: the scanners' findings are all it gets.";
  const summary = session.gateDelta
    ? renderDeltaSummary({
        delta: session.gateDelta,
        verdict: deltaVerdict(session.gateDelta, requiredControls),
        heading: `${PRODUCT_NAME} Terraform review (scan only)`,
        note,
      })
    : [
        `## ${PRODUCT_NAME} Terraform review (scan only)`,
        "",
        `> ${note}`,
        "",
        session.gateConcerns
          ? "The base could not be scanned, so every finding in the changed tree is judged as new. " +
            "`fetch-depth: 0` on actions/checkout restores the comparison."
          : "No Terraform was scanned.",
      ].join("\n");
  await finalizeWithoutAgent({ toolState: input.toolState, requiredControls, summary });
  return { success: true };
}
