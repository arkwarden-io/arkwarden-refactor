/**
 * The one way out of the agent shell's network namespace (SEC-06).
 *
 * The sandboxed shell has no interface but a loopback, so it cannot open a
 * socket to anything. A small relay inside the namespace forwards its proxy
 * traffic to a unix socket, and this server sits on the other end of that
 * socket, OUTSIDE the sandbox, in the engine process. It speaks only HTTP
 * CONNECT and decides every tunnel itself:
 *
 *   - the target must be a hostname that is on the allow-list. An IP literal in
 *     any spelling, and any port but 443, is refused before the list is read;
 *   - the name is resolved HERE and every address it resolves to must be public
 *     (not loopback, private, link-local, the cloud metadata address, CGNAT,
 *     multicast, a ULA, or a v6 transition form that embeds one). One bad
 *     address refuses the whole name, so an attacker's record set cannot hide a
 *     private target behind a public one;
 *   - the tunnel is opened to the address that was just checked, never to the
 *     name again, so a DNS answer that changes between the check and the connect
 *     (rebinding) is not followed.
 *
 * Plain `http://` requests are refused outright: the proxy tunnels TLS and
 * never reads or rewrites a request, so there is nothing in it to forward.
 *
 * Every refusal is counted by host, so the run summary can name what a run
 * needed and the repo can add it to `shell_network_allow`.
 */
import { promises as dns } from "node:dns";
import { chmodSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { BlockList, connect, isIP, type Socket } from "node:net";
import { errorMessage } from "@infraweaver-io/core/errors";

/** the only port a tunnel may reach: the proxy carries HTTPS, nothing else. */
const ALLOWED_PORT = 443;

/** why a request was refused; shown to the person adding a host, so each is specific. */
export type RefusalReason =
  | "not-allowed"
  | "ip-literal"
  | "bad-port"
  | "bad-target"
  | "private-address"
  | "dns-failed"
  | "plain-http";

type Refusal = {
  allowed: false;
  host: string;
  reason: RefusalReason;
  detail: string;
};

/** one vetted address of an allowed name. */
type VettedAddress = { address: string; family: 4 | 6 };

type Verdict =
  | {
      allowed: true;
      host: string;
      /** the first vetted address; `addresses[0]` */
      address: string;
      family: 4 | 6;
      /** every address the name resolved to, all public, in the resolver's order */
      addresses: readonly VettedAddress[];
    }
  | Refusal;

/** one refused host, as the run summary reports it. */
export interface RefusedHost {
  host: string;
  reason: RefusalReason;
  count: number;
}

/** lower-case, one trailing dot removed: how a name is compared to the list. */
function normalizeHost(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return lower.endsWith(".") ? lower.slice(0, -1) : lower;
}

/**
 * Does `host` match an allow-list entry? An entry is an exact hostname, or
 * `*.name`, which covers every subdomain of `name` at any depth and not `name`
 * itself (list it too when both are wanted). Entries are validated on the way in
 * (`parseShellNetworkHosts`); this only compares.
 */
export function hostAllowed(host: string, entries: readonly string[]): boolean {
  for (const entry of entries) {
    if (entry.startsWith("*.")) {
      if (host.endsWith(entry.slice(1))) return true;
    } else if (host === entry) {
      return true;
    }
  }
  return false;
}

// every range a name must not resolve into. Node's BlockList treats an
// IPv4-mapped IPv6 address as the IPv4 address it wraps, so `::ffff:10.0.0.1`
// is caught by the IPv4 rules; the v6 transition forms that embed an IPv4
// address without being mapped are listed whole instead of being unpacked.
const NON_PUBLIC = new BlockList();
const V4_RANGES: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "this network", includes the unspecified address
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT, which also hosts some cloud metadata
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local: the cloud metadata endpoint 169.254.169.254
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and the broadcast address
];
const V6_RANGES: ReadonlyArray<readonly [string, number]> = [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["::", 96], // IPv4-compatible (deprecated): embeds a v4 address
  ["64:ff9b::", 96], // NAT64: embeds a v4 address
  ["64:ff9b:1::", 48], // local-use NAT64
  ["100::", 64], // discard-only
  ["2001::", 32], // Teredo: embeds a v4 address
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4: embeds a v4 address
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
];
for (const [net, prefix] of V4_RANGES) NON_PUBLIC.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of V6_RANGES) NON_PUBLIC.addSubnet(net, prefix, "ipv6");

/** true when `address` is a global unicast address the shell may be given a tunnel to. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return !NON_PUBLIC.check(address, family === 4 ? "ipv4" : "ipv6");
}

/** an IP literal in any spelling a resolver or URL parser would take for one. */
function looksLikeIpLiteral(host: string): boolean {
  if (isIP(host) !== 0) return true;
  // dotted or bare decimal, octal and hex forms (`127.1`, `2130706433`, `0x7f.1`)
  // that getaddrinfo accepts as an address.
  return /^(0x[0-9a-f]*|[0-9]+)(\.(0x[0-9a-f]*|[0-9]+))*$/i.test(host);
}

/** split a CONNECT authority into host and port, or null when it is not `host:port`. */
function splitAuthority(authority: string): { host: string; port: number } | null {
  const text = authority.trim();
  if (text.startsWith("[")) {
    // a bracketed v6 literal: never a hostname, but it is reported as what it is.
    const end = text.indexOf("]");
    if (end < 0) return null;
    const rest = text.slice(end + 1);
    if (!/^:\d{1,5}$/.test(rest)) return null;
    return { host: text.slice(1, end), port: Number(rest.slice(1)) };
  }
  const colon = text.lastIndexOf(":");
  if (colon <= 0) return null;
  const port = text.slice(colon + 1);
  if (!/^\d{1,5}$/.test(port)) return null;
  return { host: text.slice(0, colon), port: Number(port) };
}

/** what the proxy needs from the resolver: every address a name has. */
export type Resolve = (host: string) => Promise<Array<{ address: string; family: number }>>;

const systemResolve: Resolve = (host) => dns.lookup(host, { all: true, verbatim: true });

/** a name refused for a reason; the host is only echoed back when it is safe to print. */
function refuse(host: string, reason: RefusalReason, detail: string): Refusal {
  return { allowed: false, host, reason, detail };
}

/**
 * Decide one CONNECT authority. Pure but for the resolver, which is injected so
 * the rebinding and private-address cases are testable without a network.
 */
export async function vetConnectTarget(
  authority: string,
  opts: { hosts: readonly string[]; resolve?: Resolve },
): Promise<Verdict> {
  const parts = splitAuthority(authority);
  if (!parts) return refuse("", "bad-target", "the CONNECT target is not host:port");
  const host = normalizeHost(parts.host);
  if (looksLikeIpLiteral(host) || authority.trim().startsWith("[")) {
    return refuse(host, "ip-literal", "IP addresses are never allowed; use a hostname");
  }
  if (!/^[a-z0-9.-]+$/.test(host) || host.startsWith(".") || host.includes("..")) {
    return refuse("", "bad-target", "the CONNECT target is not a plain hostname");
  }
  if (parts.port !== ALLOWED_PORT) {
    return refuse(host, "bad-port", `only port ${ALLOWED_PORT} is allowed`);
  }
  if (!hostAllowed(host, opts.hosts)) {
    return refuse(host, "not-allowed", "the host is not on the shell network allow-list");
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await (opts.resolve ?? systemResolve)(host);
  } catch (error) {
    return refuse(host, "dns-failed", `the name did not resolve (${errorMessage(error)})`);
  }
  const first = addresses[0];
  if (!first) return refuse(host, "dns-failed", "the name resolved to no address");
  // ALL of them, not the one that will be used: a name that has any private
  // address is one an attacker controls the answers for.
  const blocked = addresses.find((a) => !isPublicAddress(a.address));
  if (blocked) {
    return refuse(host, "private-address", `the name resolves to a non-public address`);
  }
  const vetted = addresses.map(
    (a): VettedAddress => ({
      address: a.address,
      family: a.family === 6 ? 6 : 4,
    }),
  );
  return {
    allowed: true,
    host,
    address: first.address,
    family: first.family === 6 ? 6 : 4,
    addresses: vetted,
  };
}

export interface EgressProxy {
  /** the unix socket the in-namespace relay connects to. */
  socketPath: string;
  /** refused hosts so far, most-requested first. */
  refused(): RefusedHost[];
  /** tunnels opened so far. */
  allowedCount(): number;
  close(): Promise<void>;
}

interface EgressProxyOptions {
  socketPath: string;
  hosts: readonly string[];
  /** called once per request that was refused. */
  onRefused?: (verdict: Refusal) => void;
  /** test seams. */
  resolve?: Resolve;
  openUpstream?: (address: string, family: 4 | 6) => Socket;
}

/** how long one address gets to answer before the next vetted one is tried. */
const CONNECT_TIMEOUT_MS = 5_000;
/** how many of a name's vetted addresses a tunnel tries before it answers 502. */
const MAX_DIAL_ATTEMPTS = 4;
const IDLE_TIMEOUT_MS = 120_000;
const MAX_TUNNELS = 256;

/** a short status line a client prints when a tunnel is refused. */
function refusalStatus(verdict: Refusal): string {
  return `Refused by the infraweaver shell network allow-list (${verdict.reason})`;
}

/** safe to print in a log line or a Markdown table: a hostname, or a placeholder. */
export function displayHost(host: string): string {
  return /^[a-z0-9.-]{1,253}$/.test(host) ? host : "(not a hostname)";
}

function refuseTunnel(socket: Socket, verdict: Refusal, status: number): void {
  const body = `${refusalStatus(verdict)}: ${verdict.detail}\n`;
  socket.end(
    `HTTP/1.1 ${status} ${refusalStatus(verdict)}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
}

/** Start the proxy on `socketPath` (owner-only). Resolves once it is listening. */
export async function startEgressProxy(opts: EgressProxyOptions): Promise<EgressProxy> {
  const refused = new Map<string, RefusedHost>();
  const tunnels = new Set<Socket>();
  let allowedTunnels = 0;

  const record = (verdict: Refusal): void => {
    const host = displayHost(verdict.host);
    const key = `${host}\u0000${verdict.reason}`;
    const seen = refused.get(key);
    if (seen) seen.count += 1;
    else refused.set(key, { host, reason: verdict.reason, count: 1 });
    opts.onRefused?.({ ...verdict, host });
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    // a plain-http request: this proxy tunnels TLS and forwards nothing else.
    let host = "";
    try {
      host = normalizeHost(new URL(req.url ?? "").hostname);
    } catch {
      // not an absolute-form URL: nothing to name.
    }
    const verdict = refuse(host, "plain-http", "plain http is not proxied; use https");
    record(verdict);
    const body = `${refusalStatus(verdict)}: ${verdict.detail}\n`;
    res.writeHead(403, refusalStatus(verdict), {
      "Content-Type": "text/plain",
      "Content-Length": Buffer.byteLength(body),
      Connection: "close",
    });
    res.end(body);
  });
  server.maxConnections = MAX_TUNNELS;
  // a client that never finishes its request line must not hold a slot.
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000;

  server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
    client.on("error", () => client.destroy());
    void (async () => {
      const verdict = await vetConnectTarget(req.url ?? "", {
        hosts: opts.hosts,
        ...(opts.resolve ? { resolve: opts.resolve } : {}),
      });
      if (!verdict.allowed) {
        record(verdict);
        refuseTunnel(client, verdict, 403);
        return;
      }
      const open = opts.openUpstream ?? defaultOpen;
      // the vetted addresses, in the resolver's order, each tried until one answers: a
      // name with a v6 address first on a v4-only runner still connects through the v4 one
      const candidates = verdict.addresses.slice(0, MAX_DIAL_ATTEMPTS);
      let upstream: Socket | undefined;
      let timer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        clearTimeout(timer);
        tunnels.delete(client);
        if (upstream) tunnels.delete(upstream);
        client.destroy();
        upstream?.destroy();
      };
      const dial = (index: number): void => {
        const target = candidates[index];
        if (!target || client.destroyed) {
          finish();
          return;
        }
        const socket = open(target.address, target.family);
        upstream = socket;
        tunnels.add(socket);
        timer = setTimeout(() => socket.destroy(new Error("connect timeout")), CONNECT_TIMEOUT_MS);
        // per socket: a socket that failed earlier must not end the tunnel a later one carries
        let established = false;
        socket.once("connect", () => {
          clearTimeout(timer);
          established = true;
          allowedTunnels += 1;
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length > 0) socket.write(head);
          client.pipe(socket);
          socket.pipe(client);
          client.setTimeout(IDLE_TIMEOUT_MS, finish);
          socket.setTimeout(IDLE_TIMEOUT_MS, finish);
        });
        let failed = false;
        const fail = (): void => {
          if (established) {
            finish();
            return;
          }
          if (failed) return;
          failed = true;
          clearTimeout(timer);
          tunnels.delete(socket);
          socket.destroy();
          if (index + 1 < candidates.length && !client.destroyed) {
            dial(index + 1);
            return;
          }
          if (!client.destroyed) {
            client.end(
              "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            );
          }
          finish();
        };
        socket.on("error", fail);
        socket.on("close", fail);
      };
      tunnels.add(client);
      client.on("close", finish);
      dial(0);
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  // the socket's directory is already 0700; this closes the window the umask leaves.
  chmodSync(opts.socketPath, 0o600);
  // the server never keeps the engine alive on its own.
  server.unref();

  return {
    socketPath: opts.socketPath,
    refused: () => [...refused.values()].sort((a, b) => b.count - a.count),
    allowedCount: () => allowedTunnels,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of tunnels) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

function defaultOpen(address: string, family: 4 | 6): Socket {
  return connect({ host: address, port: ALLOWED_PORT, family });
}
