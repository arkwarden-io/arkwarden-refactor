// the in-namespace relay, run for real (no namespace needed): a loopback TCP
// port piped to the egress proxy's unix socket, as the sandbox runs it.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type EgressProxy, startEgressProxy } from "#app/mcp/shellEgressProxy";
import { RELAY_SOURCE } from "#app/mcp/shellNetwork";

let dir: string;
let proxy: EgressProxy;
let upstream: Server;
let relay: ChildProcess;
let relayPort: number;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "iw-relay-test-"));
  upstream = createServer((socket) => {
    socket.on("data", (chunk) => socket.write(`echo:${chunk.toString()}`));
    socket.on("error", () => socket.destroy());
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  const upstreamPort = typeof address === "object" && address ? address.port : 0;
  proxy = await startEgressProxy({
    socketPath: join(dir, "proxy.sock"),
    hosts: ["registry.npmjs.org"],
    resolve: async () => [{ address: "104.16.0.1", family: 4 }],
    openUpstream: () => connect({ host: "127.0.0.1", port: upstreamPort }),
  });
  relayPort = await freePort();
  relay = spawn(process.execPath, ["-e", RELAY_SOURCE, String(relayPort), proxy.socketPath], {
    stdio: "ignore",
  });
  // ready when it accepts a connection, which is what the sandbox waits for too
  await waitForPort(relayPort);
});

afterEach(async () => {
  relay.kill("SIGKILL");
  await proxy.close();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

async function waitForPort(port: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const ok = await new Promise<boolean>((resolve) => {
      const probe = connect({ host: "127.0.0.1", port });
      probe.once("connect", () => {
        probe.destroy();
        resolve(true);
      });
      probe.once("error", () => resolve(false));
    });
    if (ok) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the relay never listened");
}

function viaRelay(authority: string, payload?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = connect({ host: "127.0.0.1", port: relayPort });
    let text = "";
    let sent = false;
    client.on("connect", () =>
      client.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`),
    );
    client.on("data", (chunk) => {
      text += chunk.toString();
      if (payload && !sent && text.includes("200 Connection Established")) {
        sent = true;
        client.write(payload);
        setTimeout(() => client.end(), 150);
      }
    });
    client.on("close", () => resolve(text));
    client.on("error", reject);
    setTimeout(() => client.destroy(), 2000).unref();
  });
}

describe("the relay", () => {
  it("carries an allowed CONNECT from the loopback port to the proxy and back", async () => {
    const answer = await viaRelay("registry.npmjs.org:443", "ping");
    expect(answer).toContain("HTTP/1.1 200 Connection Established");
    expect(answer).toContain("echo:ping");
  });

  it("carries a refusal back unchanged: the host is not on the list", async () => {
    const answer = await viaRelay("attacker.example.org:443");
    expect(answer).toMatch(/^HTTP\/1\.1 403 /);
    expect(proxy.refused()).toEqual([
      { host: "attacker.example.org", reason: "not-allowed", count: 1 },
    ]);
  });

  it("carries the metadata address as a refusal too", async () => {
    const answer = await viaRelay("169.254.169.254:443");
    expect(answer).toMatch(/^HTTP\/1\.1 403 /);
    expect(proxy.allowedCount()).toBe(0);
  });
});
