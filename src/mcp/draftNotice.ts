import { PRODUCT_NAME } from "#app/brand";

/**
 * The paragraph a pull request opened as a DRAFT carries, so the person who finds it knows why it
 * is not ready and what makes it ready.
 *
 * A guarded-mode pull request opens as a draft whenever no plan covers the tree it carries (the
 * agent job holds no cloud credentials, so it never plans). The quickstart workflow has no plan or
 * verdict job, so its PRs were silent drafts: nothing on the page said why, or how to get out of
 * draft. The notice is the engine's, added at the top of the body when the engine forced the draft,
 * and left out when the model chose a draft itself (the model's own body says why).
 */

/** marks the notice, so a body that already carries it (an update of the body) does not get a second */
export const DRAFT_NOTICE_MARKER = "<!-- arkwarden:draft-notice -->";

const EXAMPLE_URL =
  "https://github.com/arkwarden-io/arkwarden-refactor/blob/main/examples/remediate-advanced.yml";

export const DRAFT_NOTICE = `${DRAFT_NOTICE_MARKER}
> **This pull request is a draft on purpose: no \`terraform plan\` of this exact commit has been reviewed yet.**
> The agent job never holds cloud credentials, so it cannot plan. ${PRODUCT_NAME} proved the change with its own checks (see the sections below), but a plan is the only thing that shows what Terraform would do to your real infrastructure, so a change stays a draft until one has been judged.
>
> **It is ready for review when either happens:**
> - a plan job and the verdict job ([\`examples/remediate-advanced.yml\`](${EXAMPLE_URL})) plan this commit and \`plan-verdict --mark-ready\` takes the pull request out of draft; or
> - you have read the diff and the validation below and click **Ready for review** yourself. The quickstart workflow has no plan job, so this is the only step it offers.`;

/** `body` with the draft notice on top, unless it already has one */
export function withDraftNotice(body: string): string {
  if (body.includes(DRAFT_NOTICE_MARKER)) return body;
  return `${DRAFT_NOTICE}\n\n${body}`;
}
