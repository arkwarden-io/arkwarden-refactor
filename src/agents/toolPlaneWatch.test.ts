import { describe, expect, it } from "vitest";
import {
  createToolPlaneWatch,
  LOST_CALLS,
  LOST_WINDOW_MS,
  ToolPlaneLostError,
} from "#app/agents/toolPlaneWatch";

// Claude Code's wordings, as they appeared in a run that lost the server.
const NOT_CONNECTED = 'MCP server "infraweaver" is not connected';
const DISCONNECTED =
  "<tool_use_error>Error: No such tool available: mcp__infraweaver__git. Its MCP server " +
  "'infraweaver' has disconnected. Continue without this tool; it becomes available again when reconnected.";
const CONNECT_TIMEOUT = "MCP tool call for 'infraweaver' timed out connecting";

function clock() {
  let t = 0;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

const lost = (text: string) => ({ toolName: "mcp__infraweaver__git", isError: true, text });

describe("createToolPlaneWatch", () => {
  it("stops once the server has stayed lost across calls and time", () => {
    const c = clock();
    const watch = createToolPlaneWatch(c.now);
    expect(watch.observe(lost(CONNECT_TIMEOUT))).toBeNull();
    c.advance(LOST_WINDOW_MS / 2);
    expect(watch.observe(lost(NOT_CONNECTED))).toBeNull();
    c.advance(LOST_WINDOW_MS / 2);
    const stop = watch.observe(lost(DISCONNECTED));
    expect(stop).toBeInstanceOf(ToolPlaneLostError);
    expect(stop?.message).toContain(`${LOST_CALLS} calls in a row over 30s`);
  });

  it("does not stop on a burst that a reconnect could still end", () => {
    const c = clock();
    const watch = createToolPlaneWatch(c.now);
    for (let i = 0; i < LOST_CALLS * 3; i++) expect(watch.observe(lost(NOT_CONNECTED))).toBeNull();
  });

  it("starts over when an infraweaver call succeeds", () => {
    const c = clock();
    const watch = createToolPlaneWatch(c.now);
    watch.observe(lost(NOT_CONNECTED));
    watch.observe(lost(NOT_CONNECTED));
    watch.observe({ toolName: "mcp__infraweaver__git", isError: false, text: "On branch main" });
    c.advance(LOST_WINDOW_MS);
    expect(watch.observe(lost(NOT_CONNECTED))).toBeNull();
  });

  it("is not reset by native tools, which keep working without the server", () => {
    const c = clock();
    const watch = createToolPlaneWatch(c.now);
    watch.observe(lost(NOT_CONNECTED));
    watch.observe({ toolName: "Read", isError: false, text: "main.tf" });
    watch.observe(lost(NOT_CONNECTED));
    c.advance(LOST_WINDOW_MS);
    expect(watch.observe(lost(NOT_CONNECTED))).toBeInstanceOf(ToolPlaneLostError);
  });

  it("ignores other servers and ordinary tool errors", () => {
    const c = clock();
    const watch = createToolPlaneWatch(c.now);
    for (let i = 0; i < LOST_CALLS + 1; i++) {
      c.advance(LOST_WINDOW_MS);
      expect(
        watch.observe({
          toolName: "x",
          isError: true,
          text: 'MCP server "terraform" is not connected',
        }),
      ).toBeNull();
      expect(
        watch.observe(lost("terraform validate failed: not connected to the registry")),
      ).toBeNull();
    }
  });
});
