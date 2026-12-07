import { runMode } from "#app/mcp/guardrails/paths";
import { NON_COMMITTING_MODES } from "#app/modes";
import type { ToolState } from "#app/toolState";

/**
 * Review-family modes (`NON_COMMITTING_MODES`) complete by submitting a review,
 * a plan comment or a verdict — they must never write code to a branch.
 *
 * The behavioural mode is chosen at RUNTIME via `select_mode`, after the tool
 * set has already been registered, so the git-write tools enforce this at call
 * time rather than being withheld at build time. A run with no mode yet
 * (neither pinned nor `select_mode` called) is refused too: every push
 * guardrail is keyed on the mode, so a write before one is chosen would pass
 * none of them. A PINNED review mode is not offered these tools at all
 * (`REVIEW_WITHHELD_TOOLS`); this is the backstop for the run whose mode was
 * chosen late.
 *
 * This is the only reachable authenticated write path — git credentials are
 * ASKPASS-ephemeral per `$git()` call, so a raw shell `git push` has no
 * ambient credential, and the native `git` tool redirects `push` outright via
 * {@link AUTH_REQUIRED_REDIRECT}.
 *
 * It is the invocation-time counterpart to the post-run dirty-tree gate in
 * `agents/postRun.ts`, which reads the same set but only after the agent has
 * finished — too late to stop the push it is describing. Upstream #1061, where
 * an IncrementalReview run pushed an unprompted fix to a contributor's branch.
 */
export function assertWritableMode(
  ctx: {
    toolState?: Pick<ToolState, "selectedMode"> | undefined;
    payload?: { mode?: string | undefined } | undefined;
  },
  toolName: string,
): void {
  // optional-chained: a few call paths (and tests) build a ToolContext
  // without a toolState; with none there is no run to hold a mode.
  if (!ctx.toolState) return;
  // the pinned mode counts as chosen: a pinned run need not call select_mode
  // for the gates (and this refusal) to know which mode it is in.
  const mode = runMode({ toolState: ctx.toolState, payload: ctx.payload });
  if (!mode) {
    // every guardrail is keyed on the mode, so a write before one is chosen
    // would go through none of them.
    throw new Error(
      `${toolName} is blocked until a mode is selected — call select_mode first. The push and PR guardrails are bound to the selected mode, so nothing may be written to the remote before it.`,
    );
  }
  if (NON_COMMITTING_MODES.has(mode)) {
    throw new Error(
      `${toolName} is blocked in ${mode} mode — review and plan runs must not push or commit code. ` +
        `Finish by submitting your review or plan. ` +
        `If this PR genuinely needs a code change, that is a separate task from reviewing it.`,
    );
  }
}
