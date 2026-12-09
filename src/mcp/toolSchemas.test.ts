/**
 * What every registered tool advertises over the wire, as a client sees it.
 *
 * Providers reject some schema shapes outright: strict OpenAI-compatible endpoints
 * refuse an object schema without `properties` (arktype's `type({})` emits just
 * `{"type":"object"}`),
 * and Anthropic refuses `anyOf`/`oneOf`/`allOf` at the root of a tool's input schema.
 * Starting from the registry means a tool added later is checked without anyone
 * remembering to list it.
 */
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { type } from "arktype";
import { FastMCP } from "fastmcp";
import { afterAll, describe, expect, it } from "vitest";
import { ensureObjectProperties } from "#app/mcp/objectSchema";
import { buildOrchestratorTools, type ToolContext } from "#app/mcp/server";
import { addTools, execute, tool } from "#app/mcp/shared";
import { initToolState } from "#app/toolState";

function makeCtx(model: string | undefined): ToolContext {
  return {
    agentId: "claude",
    repo: { owner: "octo", name: "repo", fullName: "octo/repo", data: { default_branch: "main" } },
    payload: { event: { trigger: "unknown" }, shell: "restricted", push: "enabled", model },
    octokit: {},
    githubInstallationToken: "ghs_installation",
    gitToken: "ghs_git",
    apiToken: "api_jwt",
    modes: [],
    postCheckoutScript: null,
    prepushScript: null,
    prApproveEnabled: false,
    modeInstructions: {},
    toolState: initToolState({ progressComment: undefined }),
    runId: undefined,
    mcpServerUrl: "",
    mcpServerToken: "",
    tmpdir: tmpdir(),
    oss: false,
    plan: "none",
    resolvedModel: model,
  } as unknown as ToolContext;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") return reject(new Error("bad address"));
      srv.close(() => resolve(addr.port));
    });
  });
}

type WireTool = { name: string; inputSchema: Record<string, unknown> };

const stops: Array<() => Promise<void>> = [];
afterAll(async () => {
  for (const stop of stops.splice(0)) await stop();
});

/** serve `tools` through `addTools` on a real server and list them as a client does. */
async function listOverTheWire(ctx: ToolContext, tools: Parameters<typeof addTools>[2]) {
  const port = await freePort();
  const server = new FastMCP({ name: "schema-test", version: "0.0.1" });
  addTools(ctx, server, tools);
  await server.start({ transportType: "httpStream", httpStream: { port, host: "127.0.0.1" } });
  const client = new Client(
    { name: "test-client", version: "0.0.1" },
    { versionNegotiation: { mode: "legacy" } },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  stops.push(async () => {
    await client.close();
    await server.stop();
  });
  return (await client.listTools()).tools as WireTool[];
}

describe("ensureObjectProperties", () => {
  it("adds an empty properties map to a bare object schema", () => {
    expect(ensureObjectProperties({ type: "object" })).toEqual({ type: "object", properties: {} });
  });

  it("leaves a schema that already has properties, and non-object schemas, alone", () => {
    const withProps = { type: "object", properties: { a: { type: "string" } } };
    expect(ensureObjectProperties(withProps)).toBe(withProps);
    const str = { type: "string" };
    expect(ensureObjectProperties(str)).toBe(str);
    expect(ensureObjectProperties(undefined)).toBeUndefined();
  });
});

describe("every registered tool, as advertised to a client", () => {
  // anthropic/claude-* is the plain path; an unresolved model also turns the gemini
  // sanitizer on, and the two wrappers must compose.
  for (const [label, model] of [
    ["a concrete anthropic model", "anthropic/claude-opus-4"],
    ["an unresolved model (gemini sanitizer on)", undefined],
  ] as const) {
    it(`has an object root with properties and no root combinator, for ${label}`, async () => {
      const ctx = makeCtx(model);
      const registry = buildOrchestratorTools(ctx, {
        type: "object",
        properties: { v: { type: "string" } },
      });
      const listed = await listOverTheWire(ctx, registry);

      expect(listed.map((t) => t.name).sort()).toEqual(registry.map((t) => t.name).sort());
      expect(listed.length).toBeGreaterThan(20);
      for (const t of listed) {
        const schema = t.inputSchema;
        expect(schema.type, `${t.name}: root type`).toBe("object");
        expect(schema.properties, `${t.name}: properties`).toEqual(expect.any(Object));
        for (const key of ["anyOf", "oneOf", "allOf"]) {
          expect(schema, `${t.name}: root ${key}`).not.toHaveProperty(key);
        }
      }
    }, 30_000);
  }

  it("serves a tool with no parameters an empty properties map", async () => {
    const ctx = makeCtx("anthropic/claude-opus-4");
    const noArgs = tool({
      name: "no_args",
      description: "takes nothing",
      parameters: type({}),
      execute: execute(async () => ({ ok: true })),
    });
    const [listed] = await listOverTheWire(ctx, [noArgs]);
    expect(listed?.inputSchema).toMatchObject({ type: "object", properties: {} });
  }, 30_000);
});
