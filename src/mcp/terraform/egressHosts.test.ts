import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SHELL_NETWORK_HOSTS,
  GITHUB_SHELL_NETWORK_HOSTS,
  resolveShellNetwork,
} from "#app/mcp/shellNetworkPolicy";
import {
  terraformEgressHosts,
  terraformFetchesCode,
  terraformGithubHosts,
} from "#app/mcp/terraform/egressHosts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "iw-egresshosts-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(rel: string, text: string): void {
  const file = join(dir, rel);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
}

const mod = (source: string) => `module "m" {\n  source = "${source}"\n}\n`;
const RELEASES = [
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
];

describe("the GitHub hosts a tree's module sources need", () => {
  it.each([
    ["git::https://github.com/acme/mod.git?ref=v1.0.0"],
    ["git::https://github.com/acme/mod.git//sub?ref=abc1234"],
    ["github.com/acme/mod"],
    ["git::https://user:token@github.com/acme/mod.git"],
  ])("allows github.com, and only it, for %s", (source) => {
    write("main.tf", mod(source));
    expect(terraformGithubHosts(dir, "terraform")).toEqual(["github.com"]);
  });

  it("allows github.com for a module of the public registries, which resolves to a GitHub clone", () => {
    write("main.tf", mod("terraform-aws-modules/vpc/aws"));
    expect(terraformGithubHosts(dir, "terraform")).toEqual(["github.com"]);
    write("main.tf", mod("registry.opentofu.org/terraform-aws-modules/vpc/aws"));
    expect(terraformGithubHosts(dir, "terraform")).toEqual(["github.com"]);
  });

  it.each([
    ["a private registry", "app.terraform.io/acme/vpc/aws"],
    ["another forge", "git::https://gitlab.com/acme/mod.git"],
    ["a look-alike host", "git::https://github.com.evil.example/acme/mod.git"],
    ["ssh", "git::ssh://git@github.com/acme/mod.git"],
    ["scp-style ssh", "git@github.com:acme/mod.git"],
    ["plain http", "git::http://github.com/acme/mod.git"],
    ["the API host", "https://api.github.com/repos/acme/mod/tarball/v1"],
    ["a local path", "./modules/vpc"],
    ["an expression", "var.source"],
  ])("allows nothing for %s", (_name, source) => {
    write(
      "main.tf",
      source === "var.source" ? 'module "m" {\n  source = var.source\n}\n' : mod(source),
    );
    expect(terraformGithubHosts(dir, "terraform")).toEqual([]);
  });

  it("adds codeload for a repository archive, never the API", () => {
    write("main.tf", mod("https://github.com/acme/mod/archive/refs/tags/v1.zip"));
    expect(terraformGithubHosts(dir, "terraform").sort()).toEqual([
      "codeload.github.com",
      "github.com",
    ]);
  });

  it("finds a source inside a local module the root calls, and in a .tf.json file", () => {
    write("main.tf", mod("./modules/net"));
    write("modules/net/main.tf", mod("git::https://github.com/acme/net.git?ref=v2"));
    expect(terraformGithubHosts(dir, "terraform")).toEqual(["github.com"]);
    rmSync(join(dir, "modules"), { recursive: true });
    write("main.tf", "");
    write("extra.tf.json", JSON.stringify({ module: { m: { source: "github.com/acme/mod" } } }));
    expect(terraformGithubHosts(dir, "terraform")).toEqual(["github.com"]);
  });

  it("ignores a module the root does not reach", () => {
    write("main.tf", 'resource "null_resource" "x" {}\n');
    write("elsewhere/main.tf", mod("github.com/acme/mod"));
    expect(terraformGithubHosts(dir, "terraform")).toEqual([]);
  });

  it("adds nothing for an unreadable or empty tree", () => {
    expect(terraformGithubHosts(join(dir, "missing"), "terraform")).toEqual([]);
    expect(terraformGithubHosts(dir, "terraform")).toEqual([]);
  });
});

describe("the GitHub hosts a tree's providers need", () => {
  const providers = (body: string) => `terraform {\n  required_providers {\n${body}\n  }\n}\n`;

  it("adds none for hashicorp providers, written either way", () => {
    write(
      "main.tf",
      providers(
        'aws = { source = "hashicorp/aws", version = "~> 5.0" }\n    random = "~> 3.0"\n    null = { source = "registry.terraform.io/hashicorp/null" }',
      ),
    );
    expect(terraformGithubHosts(dir, "terraform")).toEqual([]);
  });

  it("adds github.com and the release-asset hosts for any other namespace", () => {
    write("main.tf", providers('datadog = { source = "DataDog/datadog" }'));
    expect(terraformGithubHosts(dir, "terraform")).toEqual(RELEASES);
  });

  it("leaves a private registry's providers to shell_network_allow", () => {
    write("main.tf", providers('x = { source = "app.terraform.io/acme/x" }'));
    expect(terraformGithubHosts(dir, "terraform")).toEqual([]);
  });

  it("gives OpenTofu the release hosts whatever the tree says: its registry points at GitHub releases", () => {
    write("main.tf", providers('aws = { source = "hashicorp/aws" }'));
    expect(terraformGithubHosts(dir, "tofu")).toEqual(RELEASES);
    expect(terraformGithubHosts(dir, "/usr/local/bin/tofu")).toEqual(RELEASES);
  });
});

describe("the allow-list a sandboxed init, and a plan, gets", () => {
  it("is the shell's less every GitHub default, plus what the tree needs", () => {
    write("main.tf", mod("git::https://github.com/acme/mod.git"));
    const { policy } = resolveShellNetwork(undefined, undefined);
    const hosts = terraformEgressHosts(policy, dir, "terraform");
    expect(hosts).toEqual([
      ...DEFAULT_SHELL_NETWORK_HOSTS.filter((h) => !GITHUB_SHELL_NETWORK_HOSTS.includes(h)),
      "github.com",
    ]);
    expect(hosts).not.toContain("api.github.com");
    expect(hosts).not.toContain("pypi.org");
  });

  it("gives init github.com for a tree that names it though the shell's defaults no longer hold it", () => {
    write("main.tf", mod("git::https://github.com/acme/mod.git"));
    const { policy } = resolveShellNetwork(undefined, undefined);
    expect(policy.hosts).not.toContain("github.com");
    expect(terraformEgressHosts(policy, dir, "terraform")).toContain("github.com");
  });

  it("keeps github.com for init when the workflow restored it, and still gives plan none", () => {
    const { policy } = resolveShellNetwork(undefined, undefined, "github.com");
    expect(terraformEgressHosts(policy, dir, "terraform")).toContain("github.com");
    expect(terraformEgressHosts(policy, dir, "terraform", ["plan"])).not.toContain("github.com");
  });

  it("keeps a GitHub host the repo listed in shell_network_allow", () => {
    const { policy } = resolveShellNetwork("api.github.com, artifacts.corp.example.com", undefined);
    const hosts = terraformEgressHosts(policy, dir, "terraform");
    expect(hosts).toContain("api.github.com");
    expect(hosts).toContain("artifacts.corp.example.com");
    expect(hosts).not.toContain("github.com");
  });

  it("gives plan no GitHub host at all, whatever the tree names or the repo listed", () => {
    write("main.tf", mod("git::https://github.com/acme/mod.git"));
    const { policy } = resolveShellNetwork(
      "api.github.com, raw.githubusercontent.com, artifacts.corp.example.com",
      undefined,
      "github.com",
    );
    for (const args of [["plan", "-input=false"], ["apply"], ["refresh"], ["destroy"]]) {
      const hosts = terraformEgressHosts(policy, dir, "terraform", args);
      expect(hosts).toContain("registry.terraform.io");
      expect(hosts).toContain("artifacts.corp.example.com");
      expect(hosts.filter((h) => /github/i.test(h))).toEqual([]);
    }
    const tofu = terraformEgressHosts(policy, dir, "tofu", ["plan"]);
    expect(tofu.filter((h) => /github/i.test(h))).toEqual([]);
  });

  it("gives plan no host that takes package or page publishes, even one the repo listed", () => {
    const { policy } = resolveShellNetwork(
      "ghcr.io, registry.npmjs.org, registry.yarnpkg.com, upload.pypi.org, acme.github.io, *.github.io, artifacts.corp.example.com",
      undefined,
    );
    const hosts = terraformEgressHosts(policy, dir, "terraform", ["plan"]);
    expect(hosts).toContain("artifacts.corp.example.com");
    for (const host of [
      "ghcr.io",
      "registry.npmjs.org",
      "registry.yarnpkg.com",
      "upload.pypi.org",
      "acme.github.io",
      "*.github.io",
    ]) {
      expect(hosts).not.toContain(host);
    }
    // init may still download from them when the repo listed them
    expect(terraformEgressHosts(policy, dir, "terraform", ["init"])).toContain("ghcr.io");
  });

  it("tells the commands that download code from the ones that run it", () => {
    expect(terraformFetchesCode(["init", "-input=false"])).toBe(true);
    expect(terraformFetchesCode(["get"])).toBe(true);
    expect(terraformFetchesCode(["providers", "lock"])).toBe(true);
    expect(terraformFetchesCode(["plan"])).toBe(false);
    expect(terraformFetchesCode(["-chdir=x", "plan"])).toBe(false);
    expect(terraformFetchesCode(["providers", "schema", "-json"])).toBe(false);
    expect(terraformFetchesCode([])).toBe(false);
  });

  it("never adds api.github.com for a tree that names it", () => {
    write("main.tf", mod("https://api.github.com/repos/acme/mod/tarball/v1"));
    const { policy } = resolveShellNetwork(undefined, undefined);
    expect(terraformEgressHosts(policy, dir, "terraform")).not.toContain("api.github.com");
  });
});
