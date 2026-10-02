import { formatMcpToolRef, infraweaverMcpName } from "#app/external";

/**
 * Notices when the agent has lost the infraweaver tool server, so the run stops
 * instead of spending its budget without it.
 *
 * Every deliverable — the push, the pull request, the review, the final
 * progress report — goes through that server. Once Claude Code drops it, each
 * call fails at once with "not connected", and a model told to keep trying
 * retries in a tight loop until the token quota ends the run: a refactor did
 * exactly that for 41 minutes and 8.5M tokens.
 *
 * One lost call is not enough to stop on: Claude Code reconnects, and a call
 * that lands mid-reconnect fails the same way. The run stops only after
 * {@link LOST_CALLS} such failures in a row spanning at least
 * {@link LOST_WINDOW_MS}, with no infraweaver call succeeding in between.
 */
export const LOST_CALLS = 3;
export const LOST_WINDOW_MS = 30_000;

/** Claude Code's wordings for a call to a server it no longer has. */
const LOST = new RegExp(
  [
    `MCP server ["']${infraweaverMcpName}["'] is not connected`,
    `MCP server ["']${infraweaverMcpName}["'] has disconnected`,
    `MCP server ["']${infraweaverMcpName}["'] transport dropped mid-call`,
    `MCP tool call for ["']${infraweaverMcpName}["'] timed out connecting`,
  ].join("|"),
);

const TOOL_PREFIX = formatMcpToolRef("claude", "");

export class ToolPlaneLostError extends Error {
  constructor(calls: number, seconds: number) {
    super(
      `the agent lost the ${infraweaverMcpName} tool server: ${calls} calls in a row over ${seconds}s ` +
        "failed because it was not connected, so the run was stopped rather than continuing " +
        "without the tools that deliver its result",
    );
    this.name = "ToolPlaneLostError";
  }
}

export interface ToolResult {
  /** the tool that was called, when known. */
  toolName: string | undefined;
  isError: boolean;
  text: string;
}

export function createToolPlaneWatch(now: () => number = Date.now) {
  let streak = 0;
  let since = 0;
  return {
    /** Record one tool result; returns the error to stop with once the server is lost. */
    observe(result: ToolResult): ToolPlaneLostError | null {
      if (result.isError && LOST.test(result.text)) {
        if (streak === 0) since = now();
        streak += 1;
        const elapsed = now() - since;
        return streak >= LOST_CALLS && elapsed >= LOST_WINDOW_MS
          ? new ToolPlaneLostError(streak, Math.round(elapsed / 1000))
          : null;
      }
      if (!result.isError && result.toolName?.startsWith(TOOL_PREFIX)) streak = 0;
      return null;
    },
  };
}

export type ToolPlaneWatch = ReturnType<typeof createToolPlaneWatch>;
