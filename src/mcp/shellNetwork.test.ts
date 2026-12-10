import { describe, expect, it } from "vitest";
import {
  netnsStartupScript,
  renderShellNetworkSummary,
  SANDBOX_PROXY_PORT,
  shellProxyEnv,
} from "#app/mcp/shellNetwork";
import {
  DEFAULT_SHELL_NETWORK_HOSTS,
  isShellNetworkHost,
  parseShellNetworkHosts,
  resolveShellNetwork,
  WITHHELD_SHELL_NETWORK_HOSTS,
} from "#app/mcp/shellNetworkPolicy";

describe("default allow-list", () => {
  it("covers the package managers and what terraform init downloads", () => {
    for (const host of [
      "files.pythonhosted.org",
      "registry.terraform.io",
      "releases.hashicorp.com",
      "registry.opentofu.org",
      "objects.githubusercontent.com",
      "release-assets.githubusercontent.com",
      "codeload.github.com",
    ]) {
      expect(DEFAULT_SHELL_NETWORK_HOSTS).toContain(host);
    }
  });

  it("leaves out github.com and pypi.org, which take a push and a publish with any token", () => {
    expect(WITHHELD_SHELL_NETWORK_HOSTS).toEqual(["github.com", "pypi.org"]);
    for (const host of ["github.com", "pypi.org", "upload.pypi.org", "test.pypi.org"]) {
      expect(DEFAULT_SHELL_NETWORK_HOSTS).not.toContain(host);
      expect(resolveShellNetwork(undefined, undefined).policy.hosts).not.toContain(host);
    }
  });

  it("puts a withheld host back only from the workflow input", () => {
    const { policy, warnings } = resolveShellNetwork(undefined, undefined, "GitHub.com, pypi.org");
    expect(warnings).toEqual([]);
    expect(policy.hosts).toContain("github.com");
    expect(policy.hosts).toContain("pypi.org");
    expect(policy.extra).toEqual(["github.com", "pypi.org"]);
  });

  it("ignores a withheld host written in .arkwarden.yml: the opt-in is never a file in the checkout", () => {
    const { policy, warnings } = resolveShellNetwork(
      "github.com, pypi.org, mirror.example.com",
      undefined,
    );
    expect(policy.hosts).not.toContain("github.com");
    expect(policy.hosts).not.toContain("pypi.org");
    expect(policy.hosts).toContain("mirror.example.com");
    expect(policy.extra).toEqual(["mirror.example.com"]);
    expect(warnings).toHaveLength(2);
    expect(warnings.join("\n")).toContain("shell_network_restore");
  });

  it("restores only the withheld hosts: any other entry of the input is refused", () => {
    const { policy, warnings } = resolveShellNetwork(
      undefined,
      undefined,
      "mirror.example.com, api.github.com, https://github.com, github.com",
    );
    expect(policy.hosts).toContain("github.com");
    expect(policy.hosts).not.toContain("mirror.example.com");
    expect(policy.hosts).not.toContain("api.github.com");
    expect(policy.extra).toEqual(["github.com"]);
    expect(warnings).toHaveLength(3);
  });

  it("leaves out api.github.com, registry.npmjs.org and registry.yarnpkg.com: a repo opts in with shell_network_allow", () => {
    expect(DEFAULT_SHELL_NETWORK_HOSTS).not.toContain("api.github.com");
    expect(DEFAULT_SHELL_NETWORK_HOSTS).not.toContain("registry.npmjs.org");
    expect(DEFAULT_SHELL_NETWORK_HOSTS).not.toContain("registry.yarnpkg.com");
    const { policy } = resolveShellNetwork(undefined, undefined);
    expect(policy.hosts).not.toContain("api.github.com");
    expect(policy.hosts).not.toContain("registry.npmjs.org");
    expect(policy.hosts).not.toContain("registry.yarnpkg.com");
  });

  it("lets a repo opt back in to api.github.com and registry.npmjs.org", () => {
    const { policy, warnings } = resolveShellNetwork(
      "api.github.com\nregistry.npmjs.org",
      undefined,
    );
    expect(warnings).toEqual([]);
    expect(policy.hosts).toContain("api.github.com");
    expect(policy.hosts).toContain("registry.npmjs.org");
    expect(policy.extra).toEqual(["api.github.com", "registry.npmjs.org"]);
  });

  it("refuses an invalid opt-in: a URL or an IP does not widen the list", () => {
    const { policy, warnings } = resolveShellNetwork(
      "https://api.github.com, 140.82.112.5, registry.npmjs.org:443",
      undefined,
    );
    expect(policy.hosts).not.toContain("api.github.com");
    expect(policy.hosts).not.toContain("registry.npmjs.org");
    expect(policy.extra).toEqual([]);
    expect(warnings).toHaveLength(3);
  });

  it("leaves out the Go module proxy: a module path can carry data to any origin", () => {
    expect(DEFAULT_SHELL_NETWORK_HOSTS).not.toContain("proxy.golang.org");
    expect(DEFAULT_SHELL_NETWORK_HOSTS).not.toContain("sum.golang.org");
    expect(DEFAULT_SHELL_NETWORK_HOSTS.some((h) => h.includes("golang"))).toBe(false);
  });

  it("lets a repo add the Go proxy with shell_network_allow", () => {
    const { policy } = resolveShellNetwork("proxy.golang.org\nsum.golang.org", undefined);
    expect(policy.hosts).toContain("proxy.golang.org");
    expect(policy.hosts).toContain("sum.golang.org");
  });

  it("holds only valid entries: no IP, no bare wildcard", () => {
    for (const host of DEFAULT_SHELL_NETWORK_HOSTS) expect(isShellNetworkHost(host)).toBe(true);
    expect(DEFAULT_SHELL_NETWORK_HOSTS).not.toContain("*");
  });
});

describe("isShellNetworkHost", () => {
  it.each([
    "example.com",
    "a.b.example.com",
    "*.example.com",
    "registry-1.docker.io",
    "xn--bcher-kva.example",
  ])("accepts %s", (entry) => {
    expect(isShellNetworkHost(entry)).toBe(true);
  });

  it.each([
    "*",
    "*.com",
    "**.example.com",
    "foo.*.example.com",
    "example.*",
    "localhost",
    "10.0.0.1",
    "169.254.169.254",
    "*.0.0.1",
    "::1",
    "[::1]",
    "https://example.com",
    "example.com:443",
    "example.com/path",
    "exa mple.com",
    "-bad.example.com",
    "bad-.example.com",
    "under_score.example.com",
    "example..com",
    ".example.com",
    "example.com.",
    `${"a".repeat(64)}.example.com`,
  ])("rejects %j", (entry) => {
    expect(isShellNetworkHost(entry)).toBe(false);
  });
});

describe("parseShellNetworkHosts", () => {
  it("reads commas and newlines, lower-cases, and de-duplicates", () => {
    const { hosts, ignored } = parseShellNetworkHosts(
      "Mirror.Example.com, *.corp.example.com\nmirror.example.com\n\n",
    );
    expect(hosts).toEqual(["mirror.example.com", "*.corp.example.com"]);
    expect(ignored).toEqual([]);
  });

  it("reports an entry that is not a host instead of trimming it into one", () => {
    const { hosts, ignored } = parseShellNetworkHosts(
      "https://mirror.example.com\nmirror.example.com:8443\n10.1.2.3\n*\nok.example.com",
    );
    expect(hosts).toEqual(["ok.example.com"]);
    expect(ignored).toEqual([
      "https://mirror.example.com",
      "mirror.example.com:8443",
      "10.1.2.3",
      "*",
    ]);
  });

  it("is empty for nothing", () => {
    expect(parseShellNetworkHosts(undefined)).toEqual({
      hosts: [],
      ignored: [],
    });
    expect(parseShellNetworkHosts("")).toEqual({ hosts: [], ignored: [] });
  });
});

describe("resolveShellNetwork", () => {
  it("is the defaults, restricted, when nothing is set", () => {
    const { policy, warnings } = resolveShellNetwork(undefined, undefined);
    expect(policy).toEqual({
      mode: "allowlist",
      hosts: [...DEFAULT_SHELL_NETWORK_HOSTS],
      extra: [],
    });
    expect(warnings).toEqual([]);
  });

  it("adds the repo's hosts after the defaults", () => {
    const { policy } = resolveShellNetwork(
      "artifacts.corp.example.com\n*.cdn.example.com",
      undefined,
    );
    expect(policy.mode).toBe("allowlist");
    expect(policy.extra).toEqual(["artifacts.corp.example.com", "*.cdn.example.com"]);
    expect(policy.hosts.slice(-2)).toEqual(["artifacts.corp.example.com", "*.cdn.example.com"]);
    expect(policy.hosts.slice(0, DEFAULT_SHELL_NETWORK_HOSTS.length)).toEqual([
      ...DEFAULT_SHELL_NETWORK_HOSTS,
    ]);
  });

  it("warns about each invalid host and keeps the valid ones", () => {
    const { policy, warnings } = resolveShellNetwork(
      "good.example.com, 10.0.0.1, https://x.example.com",
      undefined,
    );
    expect(policy.hosts).toContain("good.example.com");
    expect(policy.hosts).not.toContain("10.0.0.1");
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('"10.0.0.1"');
  });

  it("opts out only with the exact word `open`", () => {
    expect(resolveShellNetwork(undefined, "open").policy.mode).toBe("open");
    expect(resolveShellNetwork(undefined, " OPEN ").policy.mode).toBe("open");
    expect(resolveShellNetwork(undefined, "allowlist").policy.mode).toBe("allowlist");
  });

  it("keeps the restriction when the mode is a typo", () => {
    const { policy, warnings } = resolveShellNetwork(undefined, "off");
    expect(policy.mode).toBe("allowlist");
    expect(warnings[0]).toContain('"off"');
  });
});

describe("the namespace start-up script", () => {
  const script = netnsStartupScript({
    socketPath: "/tmp/it's/p.sock",
    nodePath: "/opt/node/bin/node",
  });

  it("brings loopback up, starts the relay, and exits nonzero if it never listens", () => {
    expect(script).toContain("ip link set lo up");
    expect(script).toContain(`'/opt/node/bin/node' -e `);
    expect(script).toContain(` ${SANDBOX_PROXY_PORT} `);
    expect(script).toContain(`/dev/tcp/127.0.0.1/${SANDBOX_PROXY_PORT}`);
    expect(script).toContain("exit 97");
  });

  it("quotes the socket path", () => {
    expect(script).toContain(`'/tmp/it'\\''s/p.sock'`);
  });

  it("starts the relay as the dropped user when given privilege-drop args", () => {
    const dropped = netnsStartupScript({
      socketPath: "/tmp/p.sock",
      nodePath: "/opt/node/bin/node",
      dropArgs: ["--reuid=1001", "--regid=121", "--clear-groups", "--no-new-privs", "--"],
    });
    expect(dropped).toContain(
      "setpriv --reuid=1001 --regid=121 --clear-groups --no-new-privs -- '/opt/node/bin/node' -e",
    );
    expect(script).not.toContain("setpriv");
  });
});

describe("shellProxyEnv", () => {
  it("points every proxy variable at the loopback relay and bypasses only loopback", () => {
    const env = shellProxyEnv();
    const url = `http://127.0.0.1:${SANDBOX_PROXY_PORT}`;
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
      expect(env[key]).toBe(url);
    }
    expect(env.NO_PROXY).toBe("localhost,127.0.0.1,::1");
    expect(env.no_proxy).toBe(env.NO_PROXY);
    expect(env.NODE_USE_ENV_PROXY).toBe("1");
  });
});

describe("renderShellNetworkSummary", () => {
  it("is nothing when nothing was refused and there is no note", () => {
    expect(renderShellNetworkSummary([], undefined)).toBeUndefined();
  });

  it("names each refused host with its count and says how to allow it", () => {
    const text = renderShellNetworkSummary(
      [
        { host: "pkgs.corp.example.com", reason: "not-allowed", count: 7 },
        { host: "169.254.169.254", reason: "ip-literal", count: 1 },
      ],
      undefined,
    );
    expect(text).toContain("### Shell network");
    expect(text).toContain("| `pkgs.corp.example.com` | 7 | not on the allow-list |");
    expect(text).toContain("| `169.254.169.254` | 1 | an IP address |");
    expect(text).toContain("`shell_network_allow`");
    expect(text).toContain("base branch");
  });

  it("points a refused github.com or pypi.org at the workflow input, not at the config file", () => {
    const text = renderShellNetworkSummary(
      [{ host: "github.com", reason: "not-allowed", count: 2 }],
      undefined,
    );
    expect(text).toContain("`shell_network_restore`");
    expect(text).toContain("workflow");
  });

  it("says nothing of shell_network_restore when no withheld host was refused", () => {
    const text = renderShellNetworkSummary(
      [{ host: "pkgs.corp.example.com", reason: "not-allowed", count: 1 }],
      undefined,
    );
    expect(text).not.toContain("shell_network_restore");
  });

  it("states why the shell was refused when the runner had no network namespace", () => {
    const text = renderShellNetworkSummary([], "the sandboxed shell was not started");
    expect(text).toContain("### Shell network");
    expect(text).toContain("the sandboxed shell was not started");
    expect(text).not.toContain("| Host |");
  });

  it("caps the table", () => {
    const refused = Array.from({ length: 40 }, (_, i) => ({
      host: `h${i}.example.com`,
      reason: "not-allowed" as const,
      count: 1,
    }));
    const text = renderShellNetworkSummary(refused, undefined) ?? "";
    expect(text).toContain("h24.example.com");
    expect(text).not.toContain("h25.example.com");
    expect(text).toContain("15 more");
  });
});
