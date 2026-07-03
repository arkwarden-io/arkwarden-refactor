export interface Mode {
  name: string;
  description: string;
  // step-by-step guidance returned when the agent calls select_mode.
  // custom user-defined modes supply this; built-in modes define it here.
  prompt?: string | undefined;
  // true for modes that legitimately never modify the working tree — they
  // complete by submitting a review, posting a comment, or reporting a
  // verdict. drives NON_COMMITTING_MODES (the post-run dirty-tree gate);
  // declared here, next to the mode it describes, so a new read-only mode
  // can't forget to update a hand-maintained list elsewhere.
  nonCommitting?: boolean | undefined;
}

/** binds a bare MCP tool name to its agent-specific reference (per-run, via
 * formatMcpToolRef) — the single closure each mode factory needs from computeModes. */
export type ToolRef = (toolName: string) => string;
