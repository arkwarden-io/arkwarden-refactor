/**
 * Library entry point for npm package
 * This exports the main function for programmatic usage
 */

// arktype reads its config when it builds its scopes: this must run before anything reaches
// arktype (scripts/arkConfigOrder.ts checks the built entry).
import "#app/mcp/arkConfig";

export type { Agent, AgentResult, AgentRunContext } from "#app/agents/shared";
export { type Inputs as ExecutionInputs, type MainResult, main } from "#app/main";
