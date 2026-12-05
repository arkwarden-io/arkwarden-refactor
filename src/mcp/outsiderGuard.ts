import type { ToolState } from "#app/toolState";

/**
 * Refuse an outward write once the run has read outsider text: the one place that
 * turns `untrustedTextReason` into a refusal, shared by the push tools and by
 * every tool that writes to GitHub (see `guardOutwardWrite` in mcp/shared.ts).
 * `consequence` finishes the message with what the refusal means for this tool.
 *
 * A module of its own, with a type-only import, and it must stay that way:
 * `mcp/shared.ts` imports it, and almost every module graph reaches
 * `mcp/shared.ts`. `mcp/outsiderText.ts` pulls in `utils/config/payload`, which
 * loads `#app/utils/log`; that installs the engine logger into the shared packages
 * at import time and, in a suite that mocks `#app/utils/cli`, broke
 * `@arkwarden/core/retry` inside `utils/cloud/cloudReport` (see the note in
 * `utils/telemetry.ts`).
 */
export function assertNoOutsiderText(
  toolState: Pick<ToolState, "untrustedTextReason">,
  toolName: string,
  consequence: string,
): void {
  if (toolState.untrustedTextReason === undefined) return;
  throw new Error(`${toolName} blocked: ${toolState.untrustedTextReason}. ${consequence}`);
}
