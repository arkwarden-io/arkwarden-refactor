/**
 * Re-proving the open, proven suggestions a later push made stale.
 *
 * A proof holds for the commit it was made on, so the apply command commits a
 * suggestion only at that head. After a push, the review's restatement of the
 * same finding is withheld as a duplicate of its open thread — so without this
 * step a proven suggestion could never be applied again once anything else was
 * pushed.
 *
 * Each such thread's OWN suggestion is re-proved, by the same prover, at the
 * thread's current lines on the new head. When it still holds, the thread gets
 * a reply carrying a `reproof` marker for this head and those lines, which is
 * what the apply command honours. One that no longer holds gets no reply, and
 * apply keeps refusing it.
 */
import type { OpenInfraweaverThread } from "#app/mcp/reviewComments";
import { renderCommentMarker, suggestionText } from "#app/mcp/reviewMarkers";
import type { SuggestionCandidate, SuggestionProof } from "#app/mcp/suggestionProver";
import { findingKey, type GateDelta } from "#app/mcp/terraform/scanDelta";
import { log } from "#app/utils/cli";
import { APPLY_COMMAND } from "#app/utils/github/applyCommand";

/** Returns how many threads were re-proved and replied to. */
export async function reproveStaleSuggestions(input: {
  threads: readonly OpenInfraweaverThread[];
  delta: GateDelta;
  /** the head the review is submitted at */
  headSha: string;
  prove: (candidates: SuggestionCandidate[]) => Promise<SuggestionProof[]>;
  reply: (rootCommentId: number, body: string) => Promise<void>;
}): Promise<number> {
  const stale: { rootCommentId: number; candidate: SuggestionCandidate }[] = [];
  for (const thread of input.threads) {
    const marker = thread.marker;
    if (marker?.kind !== "finding" || !marker.proven) continue;
    // proved on this head already, or of unknown origin
    if (!thread.rootCommit || thread.rootCommit === input.headSha) continue;
    // outdated (no current lines), or not on the new code
    if (thread.span?.side !== "RIGHT" || thread.rootCommentId === undefined) continue;
    const suggestion = thread.rootBody ? suggestionText(thread.rootBody) : undefined;
    if (suggestion === undefined) continue;
    // a finding the PR no longer introduces has its thread resolved, not re-proved
    const finding = input.delta.introduced.find((f) => findingKey(f) === marker.key);
    if (!finding) continue;
    stale.push({
      rootCommentId: thread.rootCommentId,
      candidate: {
        index: stale.length,
        path: thread.span.path,
        startLine: thread.span.startLine,
        line: thread.span.line,
        side: "RIGHT",
        suggestion,
        finding,
      },
    });
  }
  if (stale.length === 0) return 0;

  let reproved = 0;
  for (const proof of await input.prove(stale.map((s) => s.candidate))) {
    const entry = stale[proof.index];
    log.info(
      `» suggestion re-proof: thread ${entry?.rootCommentId ?? "?"} ${proof.proven ? "still proven" : "not proven"} — ${proof.reason}`,
    );
    if (!entry || !proof.proven) continue;
    const marker = renderCommentMarker({
      kind: "reproof",
      head: input.headSha,
      startLine: entry.candidate.startLine,
      line: entry.candidate.line,
    });
    try {
      await input.reply(
        entry.rootCommentId,
        `✅ Still proven by re-scan on \`${input.headSha.slice(0, 7)}\` — comment \`${APPLY_COMMAND}\` to commit it.\n\n${marker}`,
      );
      reproved += 1;
    } catch (error) {
      log.warning(
        `» suggestion re-proof: could not reply on thread ${entry.rootCommentId} — ${error}`,
      );
    }
  }
  return reproved;
}
