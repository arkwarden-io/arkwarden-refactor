import type { Mode, ToolRef } from "./types.ts";

export function addressReviewsMode(t: ToolRef): Mode {
  return {
    name: "AddressReviews",
    description:
      "Address PR review feedback; respond to reviewer comments; make requested changes to an existing PR",
    prompt: `### Checklist

1. **task list**: create your task list for this run as your first action.

2. Checkout the PR branch via \`${t("checkout_pr")}\`.

3. Fetch review comments via \`${t("get_review_comments")}\` and read the full conversation in each relevant thread.

4. For each thread:
   - **check intent first**: questions, explanations, and disagreement call for a reply, not a code change. Change code only when the thread's latest request explicitly asks for one; a later reply can narrow or withdraw an earlier request.
   - **verify the finding yourself** against the actual code before deciding whether to apply — every comment (human or agent) is a hypothesis, not a directive. agent reviewers especially are fallible.
   - keep requested changes **sound, minimal, and elegant**. Reject defensive checks for impossible cases, single-use abstractions, redundant comments, and tautological tests rather than mechanically applying reviewer suggestions; if a request would add bloat, push back in your reply.
   - if intent permits a code change and the finding stands, implement it using your native tools; otherwise reply without editing
   - record what was done (or why nothing was done)

5. Quality check:
   - if code changed, test and review the diff, remove unintended changes or bloat, then commit locally via \`${t("git")}\` (\`git add\` the changed files, then \`git commit -m "..."\`) — works even when \`shell\` is disabled

6. Finalize:
   - **only if code changed**, confirm a clean working tree, then push via \`${t("push_branch")}\` (same push/prepush guidance as Build mode in *SYSTEM*). If push fails, call \`${t("report_progress")}\` with the exact error and STOP without claiming a fix or resolving its threads.
   - reply ONCE per relevant thread via \`${t("reply_to_review_comment")}\`, including when no code changed. The \`comment_id\` is the root comment's numeric \`id=\` (from the first \`comment author=...\` tag in the \`${t("get_review_comments")}\` output), NOT the \`thread=\` value. The runtime dedupes identical bodies within a session.
   - resolve a thread via \`${t("resolve_review_thread")}\` (using \`thread=\` as \`thread_id\`) only after its requested fix is fully on the remote, or the user explicitly asks to resolve it. Leave discussion-only replies, partial fixes, and disagreements open for the human to mediate.
   - call \`${t("report_progress")}\` with a brief summary`,
  };
}
