// A scripted MCP client: the real server over its real transport, driven by a test instead of a
// model. A live run asks a model to call push_branch and believes what it says happened; this
// calls the tool by name with exact arguments and reads the result, so the gate itself is what
// is under test and the answer is the same every time.

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Agent, fetch as undiciFetch } from "undici";

export type ToolReply = {
  /** the tool refused or failed (the MCP `isError`). */
  isError: boolean;
  text: string;
};

export type ScriptedClient = {
  call: (name: string, args?: Record<string, unknown>) => Promise<ToolReply>;
  toolNames: () => Promise<string[]>;
  close: () => Promise<void>;
};

/**
 * Connect to the run's MCP server with its per-run bearer token, as the agent's own client does.
 * `legacy` negotiation: FastMCP speaks the 2025-era `initialize` handshake, and naming the era
 * saves the probe for a newer one that has to time out first.
 *
 * The client gets its own connection pool, closed with it. The server picks a port from a small
 * range, so a later test often lands on the port an earlier one just released, and the process-wide
 * fetch pool would reuse the earlier test's idle keep-alive socket: a socket to the old server,
 * which is still draining and then force-closes its connections, so the first call on it fails
 * with `fetch failed` / `other side closed`. A private pool can only ever hold this server's sockets.
 */
export async function connectScripted(url: string, token: string): Promise<ScriptedClient> {
  const pool = new Agent();
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: (input, init) =>
      undiciFetch(input, { ...init, dispatcher: pool } as Parameters<
        typeof undiciFetch
      >[1]) as Promise<Response>,
  });
  const client = new Client(
    { name: "scripted-client", version: "0.0.1" },
    { versionNegotiation: { mode: "legacy" } },
  );
  await client.connect(transport);

  return {
    call: async (name, args = {}) => {
      const result = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content?: { type: string; text?: string }[];
      };
      const text = (result.content ?? [])
        .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
        .join("\n");
      return { isError: result.isError === true, text };
    },
    toolNames: async () => (await client.listTools()).tools.map((t) => t.name),
    close: async () => {
      try {
        await client.close();
      } finally {
        await pool.close();
      }
    },
  };
}
