import { isShellNetworkHost } from "@arkwarden/sandbox/allowList";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SHELL_NETWORK_HOSTS,
  defaultShellNetworkPolicy,
  resolveShellNetwork,
  WITHHELD_SHELL_NETWORK_HOSTS,
} from "#app/mcp/allowListDefaults";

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

describe("defaultShellNetworkPolicy", () => {
  it("is the restricted defaults, and hands out a copy each time", () => {
    const policy = defaultShellNetworkPolicy();
    expect(policy).toEqual({
      mode: "allowlist",
      hosts: [...DEFAULT_SHELL_NETWORK_HOSTS],
      extra: [],
    });
    policy.hosts.push("example.com");
    expect(defaultShellNetworkPolicy().hosts).not.toContain("example.com");
  });
});
