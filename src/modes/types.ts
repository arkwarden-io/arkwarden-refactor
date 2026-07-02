export interface Mode {
  name: string;
  description: string;
  // step-by-step guidance returned when the agent calls select_mode.
  // custom user-defined modes supply this; built-in modes define it here.
  prompt?: string | undefined;
}

/** binds a bare MCP tool name to its agent-specific reference (per-run, via
 * formatMcpToolRef) — the single closure each mode factory needs from computeModes. */
export type ToolRef = (toolName: string) => string;
