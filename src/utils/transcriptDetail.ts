/**
 * Whether the run's log may carry the agent's own words and its tool calls' content.
 *
 * The agent reads the whole repository, so its text, a tool call's input and a tool's error
 * can name any finding: the backlog as much as what the change introduced. On a run that does
 * not show every finding (`details`), the harnesses and the tool plane log a tool call by its
 * name and an error or a passage of text by its size, and move the content to debug level.
 *
 * It is decided once per run, with the finding details (`decideFindingDetails`). Undecided, it
 * is `false`: a run that never decided names nothing in the log.
 */
let named = false;

/** Set once per run: `true` only when the run shows every finding. */
export function setTranscriptNamed(value: boolean): void {
  named = value;
}

/**
 * The names of approved modules as the log may carry them, ` (a, b)`, or "" on a run that does not
 * show everything: an organisation's list can name private repositories, and a public one's log is public.
 */
export function moduleNamesForLog(...names: string[]): string {
  return named ? ` (${names.join(", ")})` : "";
}

/** Whether the log may carry the agent's text and its tool calls' content at info level. */
export function transcriptNamed(): boolean {
  return named;
}
