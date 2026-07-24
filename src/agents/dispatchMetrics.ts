/**
 * Specialist-dispatch instrumentation.
 *
 * WHY THIS EXISTS. Review routing moved from a **count-parity** gate ("0 or 2+
 * lenses, never exactly 1", gated on diff size) to **hypothesis coverage**
 * (one specialist per falsifiable, load-bearing question, no size threshold).
 * The evaluation that adopted it named its own risk plainly: the bar to
 * dispatch *something* drops, each specialist re-reads the diff, so cost is
 * "plausibly neutral-to-slightly-up" — and the recommendation was to ship it
 * "behind a close watch on dispatch-rate/cost". See `docs/AGENT-HARDENING.md`.
 *
 * That watch never existed. Tokens were summed for the whole run with no split
 * between the orchestrator and the subagents it dispatched, so the one number
 * that would settle the question — what share of a run the specialists cost —
 * was not observable at any point. "Plausibly neutral" was an assumption with
 * no instrument behind it.
 *
 * WHAT IS MEASURED, AND HOW MUCH IT CAN BE TRUSTED. Two different qualities of
 * signal, deliberately kept apart rather than blended into one number:
 *
 *   - **Dispatch counts are exact.** They are recorded from the actual Task
 *     tool call, one per dispatch, not inferred from the event stream.
 *   - **The token split is robust but coarse.** Tokens are attributed to
 *     "orchestrator" vs "subagents", never per-lens. Per-session labels come
 *     from `SessionLabeler`, whose own contract says its FIFO dispatch↔session
 *     pairing is for log readability and is not depended on for correctness.
 *     A mis-paired label would corrupt a *per-lens* number — but both sides of
 *     a mis-pairing are still subagents, so the orchestrator/subagent split is
 *     unaffected by exactly the weakness the labeler warns about. That is why
 *     this file reports the split and not the breakdown.
 *
 * Deliberately NOT a database column. A new `WorkflowRun` field needs manual
 * production DDL, and a metric nobody looks at is not a watch. This surfaces
 * where the comparison actually gets made — the run's own log line and job
 * summary — so "before/after the routing change" is two runs side by side.
 */

import { ORCHESTRATOR_LABEL } from "#app/agents/sessionLabeler";

export interface DispatchTally {
  /** subagent dispatches this run — exact, counted at the Task call. */
  dispatches: number;
  /** dispatch count per resolved label, e.g. `lens:iam-blast-radius`. */
  byLabel: ReadonlyMap<string, number>;
  /** billable tokens (input incl. cache + output) attributed to the orchestrator. */
  orchestratorTokens: number;
  /** …and to every subagent session combined. */
  subagentTokens: number;
}

/**
 * Per-run accumulator. Lives on `ToolState` and is written by whichever harness
 * is driving, so the counts survive across agent invocations (post-run resume,
 * transient-provider retry) the same way `usageEntries` does.
 */
export class DispatchRecorder {
  #dispatches = 0;
  readonly #byLabel = new Map<string, number>();
  #orchestratorTokens = 0;
  #subagentTokens = 0;

  /** Record one subagent dispatch. Call at the Task tool_use, not at completion:
   *  a dispatch that errors out still cost the decision and usually the tokens. */
  recordDispatch(label: string): void {
    this.#dispatches++;
    this.#byLabel.set(label, (this.#byLabel.get(label) ?? 0) + 1);
  }

  /**
   * Attribute billable tokens to a session label. Anything that is not the
   * orchestrator counts as subagent — including a session the labeler could not
   * name, because an unnamed session is by definition not the orchestrator's.
   */
  recordTokens(label: string, billableTokens: number): void {
    if (!Number.isFinite(billableTokens) || billableTokens <= 0) return;
    if (label === ORCHESTRATOR_LABEL) this.#orchestratorTokens += billableTokens;
    else this.#subagentTokens += billableTokens;
  }

  tally(): DispatchTally {
    return {
      dispatches: this.#dispatches,
      byLabel: new Map(this.#byLabel),
      orchestratorTokens: this.#orchestratorTokens,
      subagentTokens: this.#subagentTokens,
    };
  }
}

/** subagent share of attributed tokens, 0–1. Null when nothing was attributed —
 *  distinct from 0, which means specialists genuinely cost nothing. */
export function subagentTokenShare(tally: DispatchTally): number | null {
  const total = tally.orchestratorTokens + tally.subagentTokens;
  if (total <= 0) return null;
  return tally.subagentTokens / total;
}

const pct = (share: number): string => `${(share * 100).toFixed(1)}%`;
const fmt = (n: number): string => n.toLocaleString("en-US");

/** One stdout line. Empty when the run dispatched nothing AND attributed nothing —
 *  a solo run has no routing to report and the line would be noise. */
export function describeDispatchTally(tally: DispatchTally): string {
  const share = subagentTokenShare(tally);
  if (tally.dispatches === 0 && share === null) return "";
  if (tally.dispatches === 0) return "» specialist dispatch: none this run";
  const labels = [...tally.byLabel.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([label, n]) => (n > 1 ? `${label}×${n}` : label))
    .join(", ");
  const cost =
    share === null
      ? "token split unavailable"
      : `${pct(share)} of billable tokens (${fmt(tally.subagentTokens)} of ${fmt(
          tally.orchestratorTokens + tally.subagentTokens,
        )})`;
  return `» specialist dispatch: ${tally.dispatches} (${labels}) — ${cost}`;
}

/**
 * Markdown block for the GitHub job summary, rendered beside the usage table.
 * Collapsed like the usage table so it costs nothing to ignore, and carries its
 * own accuracy caveat: a reader comparing two runs needs to know the split is
 * coarse before they draw a conclusion from it.
 */
export function formatDispatchSummary(tally: DispatchTally): string {
  const share = subagentTokenShare(tally);
  if (tally.dispatches === 0 && share === null) return "";

  const lines: string[] = [
    "<details>",
    "<summary>Specialist dispatch</summary>",
    "",
    `- **Dispatches:** ${tally.dispatches}`,
  ];

  if (tally.dispatches > 0) {
    const rows = [...tally.byLabel.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    );
    for (const [label, n] of rows) lines.push(`  - \`${label}\` — ${n}`);
  }

  if (share === null) {
    lines.push("- **Token split:** unavailable (no usage was attributed this run)");
  } else {
    lines.push(
      `- **Orchestrator:** ${fmt(tally.orchestratorTokens)} billable tokens`,
      `- **Subagents:** ${fmt(tally.subagentTokens)} billable tokens (${pct(share)})`,
    );
  }

  lines.push(
    "",
    "> Dispatch counts are exact. The token split is orchestrator-vs-subagent only —",
    "> per-lens attribution would rest on the session labeler's FIFO pairing, which is",
    "> maintained for log readability and not relied on for correctness.",
    "",
    "</details>",
  );
  return lines.join("\n");
}
