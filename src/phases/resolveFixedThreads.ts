import { errorMessage } from "@arkwarden/core/errors";
import type { Octokit } from "@octokit/rest";
import { PRODUCT_NAME } from "#app/brand";
import { listOpenArkwardenThreads, RESOLVE_REVIEW_THREAD_MUTATION } from "#app/mcp/reviewComments";
import { findingKey, type GateDelta } from "#app/scan/index";
import type { FixedThreads } from "#app/toolState";
import { log } from "#app/utils/cli";

/** GitHub refuses the mutation to a token without `contents: write`. */
function isForbidden(error: unknown): boolean {
  const errors = (error as { errors?: { type?: string }[] } | null)?.errors;
  return (
    errors?.some((e) => e.type === "FORBIDDEN") === true ||
    /not accessible by integration/i.test(errorMessage(error))
  );
}

/**
 * Resolve the engine's own finding threads whose finding the PR no longer
 * introduces — fixed by a push, or no longer new against the base.
 *
 * Decided by the finding key each comment carries, never by the model, and
 * before the agent starts, so the agent only ever sees threads still open.
 * Judgement threads carry no key: the agent answers those.
 *
 * A token that may not resolve threads (the workflow token needs
 * `contents: write`) stops the pass at the first refusal; the rest are counted
 * so the review can tell the author which threads to close.
 */
export async function resolveFixedFindingThreads(input: {
  octokit: Octokit;
  owner: string;
  name: string;
  pullNumber: number;
  delta: GateDelta;
}): Promise<FixedThreads> {
  const outcome: FixedThreads = { resolved: 0, unresolved: 0 };
  const threads = await listOpenArkwardenThreads({
    octokit: input.octokit,
    owner: input.owner,
    name: input.name,
    pullNumber: input.pullNumber,
  });
  const stillIntroduced = new Set(input.delta.introduced.map(findingKey));
  const fixed = threads.filter(
    (t) => t.marker?.kind === "finding" && !stillIntroduced.has(t.marker.key) && t.id,
  );
  const head = input.delta.headSha.slice(0, 7);
  let forbidden = false;
  for (const thread of fixed) {
    if (forbidden) {
      outcome.unresolved += 1;
      continue;
    }
    try {
      await input.octokit.graphql(RESOLVE_REVIEW_THREAD_MUTATION, { threadId: thread.id });
    } catch (error) {
      if (isForbidden(error)) {
        forbidden = true;
        outcome.unresolved += 1;
        log.warning(
          `» review: this token may not resolve review threads, which needs \`contents: write\` (a review's ${PRODUCT_NAME} App token is read-only on code; the job's GITHUB_TOKEN or a GH_TOKEN can carry it)`,
        );
      } else {
        log.warning(`» review: could not resolve thread ${thread.id} — ${errorMessage(error)}`);
        outcome.unresolved += 1;
      }
      continue;
    }
    outcome.resolved += 1;
    if (thread.rootCommentId !== undefined) {
      await input.octokit.rest.pulls
        .createReplyForReviewComment({
          owner: input.owner,
          repo: input.name,
          pull_number: input.pullNumber,
          comment_id: thread.rootCommentId,
          body: `✅ Fixed — the scan of \`${head}\` no longer finds this.`,
        })
        .catch((error) =>
          log.warning(`» review: resolved a thread but could not reply — ${errorMessage(error)}`),
        );
    }
  }
  if (outcome.resolved || outcome.unresolved) {
    log.info(
      `» review: ${outcome.resolved} fixed finding thread(s) resolved` +
        (outcome.unresolved ? `, ${outcome.unresolved} left open` : ""),
    );
  }
  return outcome;
}
