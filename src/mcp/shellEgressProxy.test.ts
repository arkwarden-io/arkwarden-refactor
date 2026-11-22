import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  displayHost,
  type EgressProxy,
  hostAllowed,
  isPublicAddress,
  type Resolve,
  startEgressProxy,
  vetConnectTarget,
} from "#app/mcp/shellEgressProxy";

const HOSTS = ["registry.npmjs.org", "github.com", "*.example.com"];

/** a resolver that answers from a table and fails the test on a name it was not told about. */
function resolver(table: Record<string, string[]>): Resolve & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (host: string) => {
    calls.push(host);
    const addresses = table[host];
    if (!addresses) throw new Error(`ENOTFOUND ${host}`);
    return addresses.map((address) => ({
      address,
      family: address.includes(":") ? 6 : 4,
    }));
  }) as Resolve & { calls: string[] };
  fn.calls = calls;
  return fn;
}

describe("hostAllowed", () => {
  it("matches an exact host and a *.host wildcard, and nothing else", () => {
    expect(hostAllowed("github.com", HOSTS)).toBe(true);
    expect(hostAllowed("a.b.example.com", HOSTS)).toBe(true);
    // the wildcard covers subdomains, not the apex
    expect(hostAllowed("example.com", HOSTS)).toBe(false);
    // a suffix that is not a label boundary is a different host
    expect(hostAllowed("evilgithub.com", HOSTS)).toBe(false);
    expect(hostAllowed("github.com.evil.example.org", HOSTS)).toBe(false);
    expect(hostAllowed("notexample.com", HOSTS)).toBe(false);
  });
});

describe("isPublicAddress", () => {
  it.each([
    "8.8.8.8",
    "140.82.112.3",
    "172.15.0.1",
    "172.32.0.1",
    "100.63.255.255",
    "2606:4700:4700::1111",
    "2a00:1450:4009:81f::200e",
  ])("accepts the public address %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each([
    "127.0.0.1",
    "127.255.255.254",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "169.254.0.1",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "fc00::1",
    "fd00:ec2::254",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:10.0.0.1",
    "64:ff9b::a9fe:a9fe",
    "2002:a9fe:a9fe::1",
    "not-an-address",
  ])("refuses %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

describe("vetConnectTarget", () => {
  const publicGithub = resolver({ "github.com": ["140.82.112.3"] });

  it("allows an allow-listed host that resolves to a public address", async () => {
    const verdict = await vetConnectTarget("github.com:443", {
      hosts: HOSTS,
      resolve: publicGithub,
    });
    expect(verdict).toEqual({
      allowed: true,
      host: "github.com",
      address: "140.82.112.3",
      family: 4,
      addresses: [{ address: "140.82.112.3", family: 4 }],
    });
  });

  it("compares case-insensitively and ignores one trailing dot", async () => {
    const verdict = await vetConnectTarget("GitHub.COM.:443", {
      hosts: HOSTS,
      resolve: publicGithub,
    });
    expect(verdict.allowed).toBe(true);
  });

  it("allows a wildcard subdomain", async () => {
    const verdict = await vetConnectTarget("a.example.com:443", {
      hosts: HOSTS,
      resolve: resolver({ "a.example.com": ["93.184.216.34"] }),
    });
    expect(verdict.allowed).toBe(true);
  });

  it("refuses a host that is not on the list, without resolving it", async () => {
    const resolve = resolver({ "attacker.example.org": ["93.184.216.34"] });
    const verdict = await vetConnectTarget("attacker.example.org:443", {
      hosts: HOSTS,
      resolve,
    });
    expect(verdict).toMatchObject({
      allowed: false,
      reason: "not-allowed",
      host: "attacker.example.org",
    });
    expect(resolve.calls).toEqual([]);
  });

  it.each([
    ["an IPv4 literal", "93.184.216.34:443"],
    ["the cloud metadata address", "169.254.169.254:443"],
    ["loopback", "127.0.0.1:443"],
    ["a private address", "10.0.0.5:443"],
    ["a decimal IPv4", "2130706433:443"],
    ["a hex IPv4", "0x7f000001:443"],
    ["a short dotted IPv4", "127.1:443"],
    ["a bracketed IPv6 loopback", "[::1]:443"],
    ["a bracketed IPv4-mapped IPv6", "[::ffff:169.254.169.254]:443"],
  ])("refuses %s as an IP literal, even when its text is on the list", async (_name, authority) => {
    const resolve = resolver({});
    const verdict = await vetConnectTarget(authority, {
      hosts: [...HOSTS, "169.254.169.254", "127.0.0.1", "10.0.0.5"],
      resolve,
    });
    expect(verdict).toMatchObject({ allowed: false, reason: "ip-literal" });
    expect(resolve.calls).toEqual([]);
  });

  it("refuses any port but 443", async () => {
    for (const authority of ["github.com:80", "github.com:22", "github.com:8443", "github.com:0"]) {
      const verdict = await vetConnectTarget(authority, {
        hosts: HOSTS,
        resolve: publicGithub,
      });
      expect(verdict).toMatchObject({ allowed: false, reason: "bad-port" });
    }
  });

  it.each([
    "github.com",
    "github.com:",
    ":443",
    "github.com:44x",
    "",
    "git hub.com:443",
    "a..b:443",
  ])("refuses the malformed target %j", async (authority) => {
    const verdict = await vetConnectTarget(authority, {
      hosts: HOSTS,
      resolve: publicGithub,
    });
    expect(verdict.allowed).toBe(false);
  });

  it("refuses an allow-listed name that resolves to a private address (rebinding)", async () => {
    for (const address of ["10.0.0.5", "127.0.0.1", "169.254.169.254", "::1", "fd00:ec2::254"]) {
      const verdict = await vetConnectTarget("github.com:443", {
        hosts: HOSTS,
        resolve: resolver({ "github.com": [address] }),
      });
      expect(verdict).toMatchObject({
        allowed: false,
        reason: "private-address",
      });
    }
  });

  it("refuses a name when ANY of its addresses is private, not just the first", async () => {
    const verdict = await vetConnectTarget("github.com:443", {
      hosts: HOSTS,
      resolve: resolver({ "github.com": ["140.82.112.3", "169.254.169.254"] }),
    });
    expect(verdict).toMatchObject({
      allowed: false,
      reason: "private-address",
    });
  });

  it("refuses when the name does not resolve, or resolves to nothing", async () => {
    expect(
      await vetConnectTarget("github.com:443", {
        hosts: HOSTS,
        resolve: resolver({}),
      }),
    ).toMatchObject({ allowed: false, reason: "dns-failed" });
    expect(
      await vetConnectTarget("github.com:443", {
        hosts: HOSTS,
        resolve: resolver({ "github.com": [] }),
      }),
    ).toMatchObject({ allowed: false, reason: "dns-failed" });
  });
});

describe("the proxy over its unix socket", () => {
  let dir: string;
  let proxy: EgressProxy;
  let upstream: Server;
  let upstreamPort: number;
  let upstreamTargets: string[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "iw-egress-test-"));
    // a stand-in for the internet: echoes what it is sent, upper-cased.
    upstream = createServer((socket) => {
      socket.on("data", (chunk) => socket.write(chunk.toString().toUpperCase()));
      socket.on("error", () => socket.destroy());
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    upstreamPort = typeof address === "object" && address ? address.port : 0;
    upstreamTargets = [];
  });

  afterEach(async () => {
    await proxy?.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  async function start(table: Record<string, string[]>): Promise<EgressProxy> {
    proxy = await startEgressProxy({
      socketPath: join(dir, "proxy.sock"),
      hosts: HOSTS,
      resolve: resolver(table),
      // the tunnel goes to the stand-in, and the address it was told to use is kept.
      openUpstream: (address) => {
        upstreamTargets.push(address);
        return connect({ host: "127.0.0.1", port: upstreamPort });
      },
    });
    return proxy;
  }

  /** send one raw request to the proxy and collect everything it answers until it closes or goes quiet. */
  function request(raw: string, then?: (socket: Socket) => void): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = connect(join(dir, "proxy.sock"));
      let received = "";
      let headerSeen = false;
      socket.on("connect", () => socket.write(raw));
      socket.on("data", (chunk) => {
        received += chunk.toString();
        if (!headerSeen && received.includes("\r\n\r\n")) {
          headerSeen = true;
          then?.(socket);
        }
      });
      socket.on("error", reject);
      socket.on("close", () => resolve(received));
      setTimeout(() => socket.destroy(), 1500).unref();
    });
  }

  const connectTo = (authority: string): string =>
    `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`;

  it("tunnels an allowed host to the address it checked, and bytes flow both ways", async () => {
    await start({ "github.com": ["140.82.112.3"] });
    const answer = await request(connectTo("github.com:443"), (socket) => {
      socket.write("hello");
      setTimeout(() => socket.end(), 100);
    });
    expect(answer).toContain("HTTP/1.1 200 Connection Established");
    expect(answer).toContain("HELLO");
    // it connected to the address it validated, not to the name again
    expect(upstreamTargets).toEqual(["140.82.112.3"]);
    expect(proxy.allowedCount()).toBe(1);
    expect(proxy.refused()).toEqual([]);
  });

  it("refuses a host that is not on the list and opens nothing", async () => {
    await start({ "attacker.example.org": ["93.184.216.34"] });
    const answer = await request(connectTo("attacker.example.org:443"));
    expect(answer).toMatch(/^HTTP\/1\.1 403 /);
    expect(answer).toContain("not-allowed");
    expect(upstreamTargets).toEqual([]);
    expect(proxy.refused()).toEqual([
      { host: "attacker.example.org", reason: "not-allowed", count: 1 },
    ]);
  });

  it("refuses an IP literal and the metadata address", async () => {
    await start({});
    for (const authority of ["93.184.216.34:443", "169.254.169.254:443", "[fd00:ec2::254]:443"]) {
      const answer = await request(connectTo(authority));
      expect(answer).toMatch(/^HTTP\/1\.1 403 /);
      expect(answer).toContain("ip-literal");
    }
    expect(upstreamTargets).toEqual([]);
    expect(proxy.allowedCount()).toBe(0);
  });

  it("refuses an allowed name that resolves to a private address", async () => {
    await start({ "github.com": ["169.254.169.254"] });
    const answer = await request(connectTo("github.com:443"));
    expect(answer).toMatch(/^HTTP\/1\.1 403 /);
    expect(answer).toContain("private-address");
    expect(upstreamTargets).toEqual([]);
  });

  it("counts a refusal per host and reason, most-requested first, and reports each to onRefused", async () => {
    const seen: string[] = [];
    proxy = await startEgressProxy({
      socketPath: join(dir, "proxy.sock"),
      hosts: HOSTS,
      resolve: resolver({}),
      onRefused: (verdict) => seen.push(`${verdict.host}:${verdict.reason}`),
    });
    await request(connectTo("a.example.org:443"));
    await request(connectTo("b.example.org:443"));
    await request(connectTo("b.example.org:443"));
    expect(proxy.refused()).toEqual([
      { host: "b.example.org", reason: "not-allowed", count: 2 },
      { host: "a.example.org", reason: "not-allowed", count: 1 },
    ]);
    expect(seen).toEqual([
      "a.example.org:not-allowed",
      "b.example.org:not-allowed",
      "b.example.org:not-allowed",
    ]);
  });

  it("refuses a plain http request, naming the host", async () => {
    await start({});
    const answer = await request(
      "GET http://attacker.example.org/?d=secret HTTP/1.1\r\nHost: attacker.example.org\r\n\r\n",
    );
    expect(answer).toMatch(/^HTTP\/1\.1 403 /);
    expect(answer).toContain("plain-http");
    expect(proxy.refused()).toEqual([
      { host: "attacker.example.org", reason: "plain-http", count: 1 },
    ]);
  });

  it("tries the next vetted address when the first one cannot be reached", async () => {
    const attempts: string[] = [];
    proxy = await startEgressProxy({
      socketPath: join(dir, "proxy.sock"),
      hosts: HOSTS,
      // a v6 address first, as a v4-only runner sees it: its connection fails at once
      resolve: resolver({ "github.com": ["2606:4700::1111", "140.82.112.3"] }),
      openUpstream: (address) => {
        attempts.push(address);
        return address.includes(":")
          ? connect({ host: "127.0.0.1", port: 1 })
          : connect({ host: "127.0.0.1", port: upstreamPort });
      },
    });
    const answer = await request(connectTo("github.com:443"), (socket) => {
      socket.write("hello");
      setTimeout(() => socket.end(), 100);
    });
    expect(answer).toContain("HTTP/1.1 200 Connection Established");
    expect(answer).toContain("HELLO");
    // in the resolver's order, and only the addresses it vetted
    expect(attempts).toEqual(["2606:4700::1111", "140.82.112.3"]);
    expect(proxy.allowedCount()).toBe(1);
  });

  it("answers 502 once every vetted address has failed, and no more than a few are tried", async () => {
    const attempts: string[] = [];
    const many = ["140.82.112.1", "140.82.112.2", "140.82.112.3", "140.82.112.4", "140.82.112.5"];
    proxy = await startEgressProxy({
      socketPath: join(dir, "proxy.sock"),
      hosts: HOSTS,
      resolve: resolver({ "github.com": many }),
      openUpstream: (address) => {
        attempts.push(address);
        return connect({ host: "127.0.0.1", port: 1 });
      },
    });
    const answer = await request(connectTo("github.com:443"));
    expect(answer).toMatch(/^HTTP\/1\.1 502 /);
    expect(attempts).toEqual(many.slice(0, 4));
  });

  it("answers 502 when an allowed host cannot be reached", async () => {
    proxy = await startEgressProxy({
      socketPath: join(dir, "proxy.sock"),
      hosts: HOSTS,
      resolve: resolver({ "github.com": ["140.82.112.3"] }),
      // a closed port on loopback: the connection is refused.
      openUpstream: () => connect({ host: "127.0.0.1", port: 1 }),
    });
    const answer = await request(connectTo("github.com:443"));
    expect(answer).toMatch(/^HTTP\/1\.1 502 /);
  });

  it("never prints a hostile target back as a host", () => {
    expect(displayHost("evil|host`x")).toBe("(not a hostname)");
    expect(displayHost("")).toBe("(not a hostname)");
    expect(displayHost("registry.npmjs.org")).toBe("registry.npmjs.org");
  });
});

describe("startEgressProxy", () => {
  it("stops listening when closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "iw-egress-test-"));
    try {
      const socketPath = join(dir, "p.sock");
      const proxy = await startEgressProxy({ socketPath, hosts: HOSTS });
      await proxy.close();
      const error = await new Promise<NodeJS.ErrnoException>((resolve) => {
        connect(socketPath).once("error", resolve);
      });
      expect(["ENOENT", "ECONNREFUSED"]).toContain(error.code);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
