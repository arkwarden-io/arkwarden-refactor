import { describe, expect, it, vi } from "vitest";
import { type ArkwardenTool, withClientCapabilities } from "#app/mcp/shared";

function run(sessions: { sessionId?: string; clientCapabilities: unknown }[], sessionId?: string) {
  const seen = vi.fn();
  const tool = { name: "t", execute: async (_a: unknown, ctx: unknown) => seen(ctx) };
  const server = { sessions } as never;
  return withClientCapabilities(server, tool as unknown as ArkwardenTool)
    .execute?.({}, { sessionId } as never)
    .then(() => seen.mock.calls[0]?.[0] as { clientCapabilities: unknown });
}

describe("withClientCapabilities", () => {
  it("changes nothing a client sees when it lists tools: only execute is replaced", () => {
    const tool = {
      name: "t",
      description: "d",
      parameters: { a: 1 },
      annotations: { readOnlyHint: true },
      mutates: true,
      reach: "git",
      execute: async () => "x",
    };
    const wrapped = withClientCapabilities(
      { sessions: [] } as never,
      tool as unknown as ArkwardenTool,
    );
    const { execute: before, ...rest } = tool;
    const { execute: after, ...wrappedRest } = wrapped;
    expect(wrappedRest).toEqual(rest);
    expect(after).not.toBe(before);
  });

  const caps = { elicitation: { form: {} } };

  it("gives a tool the capabilities of the only session", async () => {
    expect((await run([{ clientCapabilities: caps }]))?.clientCapabilities).toBe(caps);
  });

  it("picks the session the call came in on", async () => {
    const other = { elicitation: {} };
    const ctx = await run(
      [
        { sessionId: "a", clientCapabilities: other },
        { sessionId: "b", clientCapabilities: caps },
      ],
      "b",
    );
    expect(ctx?.clientCapabilities).toBe(caps);
  });

  it("advertises nothing when it cannot tell which of several sessions called", async () => {
    const ctx = await run([
      { sessionId: "a", clientCapabilities: caps },
      { sessionId: "b", clientCapabilities: caps },
    ]);
    expect(ctx?.clientCapabilities).toBeNull();
    // and says so, so a caller does not read "nothing advertised" as "cannot be asked"
    expect((ctx as { sessionAmbiguous?: boolean }).sessionAmbiguous).toBe(true);
  });

  it("is not ambiguous with one session, a matching session or none", async () => {
    for (const ctx of [
      await run([{ clientCapabilities: caps }]),
      await run(
        [
          { sessionId: "a", clientCapabilities: caps },
          { sessionId: "b", clientCapabilities: caps },
        ],
        "a",
      ),
      await run([]),
    ]) {
      expect((ctx as { sessionAmbiguous?: boolean }).sessionAmbiguous).toBeFalsy();
    }
  });

  it("advertises nothing when there is no session or the client sent no capabilities", async () => {
    expect((await run([]))?.clientCapabilities).toBeNull();
    expect((await run([{ clientCapabilities: null }]))?.clientCapabilities).toBeNull();
  });
});
