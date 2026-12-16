import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setEnvAllowlist } from "@arkwarden/core/secrets";
import { getSandboxHost, hostCredentialEnv } from "@arkwarden/sandbox/host";
import { shellNetworkPolicy } from "@arkwarden/sandbox/network";
import { credentialCover } from "@arkwarden/sandbox/workspaceCredentials";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_PREFIX } from "#app/brand";
import { DEFAULT_SHELL_NETWORK_HOSTS } from "#app/mcp/allowListDefaults";
import { ASKPASS_DIR_PREFIX } from "#app/mcp/harnessSeal";
import { shellEnv } from "#app/mcp/sandboxHost";

/** every GitHub and registry credential the shell must never see */
const CREDENTIALS = [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  // Azure Pipelines and GitLab CI job tokens, and the GitLab write run's project access token
  "SYSTEM_ACCESSTOKEN",
  "CI_JOB_TOKEN",
  "ARKWARDEN_GITLAB_TOKEN",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "TWINE_PASSWORD",
  "PYPI_TOKEN",
  "CARGO_REGISTRY_TOKEN",
];

const FEDERATION = [
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "ANTHROPIC_SERVICE_ACCOUNT_ID",
  "ANTHROPIC_WORKSPACE_ID",
];

afterEach(() => {
  vi.unstubAllEnvs();
  setEnvAllowlist("");
});

describe("the sandbox host's environment", () => {
  it("carries no GitHub, GitLab or registry credential in either mode, allow-listed or not", () => {
    for (const name of CREDENTIALS) vi.stubEnv(name, "canary-credential-value");
    vi.stubEnv("CI", "true");
    vi.stubEnv("PATH", "/usr/bin");
    vi.stubEnv("TF_IN_AUTOMATION", "1");
    setEnvAllowlist(CREDENTIALS.join("\n"));
    for (const mode of ["restricted", "inherit"] as const) {
      const env = shellEnv(mode);
      for (const name of CREDENTIALS) expect(env, `${mode} ${name}`).not.toHaveProperty(name);
      expect(JSON.stringify(env)).not.toContain("canary-credential-value");
      expect(env.CI).toBe("true");
      expect(env.PATH).toBe("/usr/bin");
    }
    expect(shellEnv("inherit").TF_IN_AUTOMATION).toBe("1");
  });

  it("carries no Anthropic federation variable in either mode, allow-listed or not", () => {
    for (const name of FEDERATION) vi.stubEnv(name, "canary-federation-value");
    vi.stubEnv("TF_IN_AUTOMATION", "1");
    setEnvAllowlist(FEDERATION.join("\n"));
    for (const mode of ["restricted", "inherit"] as const) {
      const env = shellEnv(mode);
      for (const name of FEDERATION) expect(env, `${mode} ${name}`).not.toHaveProperty(name);
      expect(JSON.stringify(env)).not.toContain("canary-federation-value");
    }
    expect(shellEnv("inherit").TF_IN_AUTOMATION).toBe("1");
  });

  it("never hands the Vertex service-account key to the shell, in either mode", () => {
    vi.stubEnv("VERTEX_SERVICE_ACCOUNT_JSON", '{"private_key":"-----BEGIN PRIVATE KEY-----"}');
    vi.stubEnv("PATH", "/usr/bin");
    setEnvAllowlist("VERTEX_SERVICE_ACCOUNT_JSON");
    for (const mode of ["restricted", "inherit"] as const) {
      expect(shellEnv(mode), mode).not.toHaveProperty("VERTEX_SERVICE_ACCOUNT_JSON");
    }
  });

  it("still drops every generic credential pointer, which the sandbox always applies", () => {
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "/work/gha-creds-1.json");
    vi.stubEnv("AWS_WEB_IDENTITY_TOKEN_FILE", "/work/token");
    vi.stubEnv("PATH", "/usr/bin");
    setEnvAllowlist("GOOGLE_APPLICATION_CREDENTIALS\nAWS_WEB_IDENTITY_TOKEN_FILE");
    for (const mode of ["restricted", "inherit"] as const) {
      const env = shellEnv(mode);
      expect(env, mode).not.toHaveProperty("GOOGLE_APPLICATION_CREDENTIALS");
      expect(env, mode).not.toHaveProperty("AWS_WEB_IDENTITY_TOKEN_FILE");
    }
  });
});

describe("the sandbox host's credential cover", () => {
  it("hides the federation token file the action keeps fresh, on top of the generic pointers", () => {
    const { pointers } = hostCredentialEnv();
    expect(pointers).toEqual(["ANTHROPIC_IDENTITY_TOKEN_FILE"]);
    const cover = credentialCover(pointers);
    expect(
      cover.credentialPointerPaths({
        ANTHROPIC_IDENTITY_TOKEN_FILE: "/runner/temp/wif/identity-token",
        GOOGLE_APPLICATION_CREDENTIALS: "/runner/temp/gcp.json",
      }),
    ).toEqual(["/runner/temp/gcp.json", "/runner/temp/wif/identity-token"]);
    expect(cover.isCredentialPointerName("ANTHROPIC_IDENTITY_TOKEN_FILE")).toBe(true);
    expect(cover.isCredentialPointerName("ANTHROPIC_ORGANIZATION_ID")).toBe(false);
  });

  it("names every federation variable, the GitLab token and the Vertex key as credentials", () => {
    const { names } = hostCredentialEnv();
    expect(names).toEqual(
      expect.arrayContaining([
        ...FEDERATION,
        `${ENV_PREFIX}GITLAB_TOKEN`,
        "VERTEX_SERVICE_ACCOUNT_JSON",
      ]),
    );
  });
});

describe("the sandbox host's files and wording", () => {
  let tempDir: string;
  beforeEach(() => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "arkwarden-host-")));
    vi.stubEnv("ARKWARDEN_TEMP_DIR", tempDir);
  });
  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("reads the run's temp dir when it is needed, and requires it where a file must go there", () => {
    const host = getSandboxHost();
    expect(host.tempDir()).toBe(tempDir);
    expect(host.requireTempDir?.()).toBe(tempDir);
    vi.stubEnv("ARKWARDEN_TEMP_DIR", "");
    expect(host.tempDir()).toBeUndefined();
    expect(() => host.requireTempDir?.()).toThrow(/ARKWARDEN_TEMP_DIR/);
  });

  it("covers the product's on-disk secret store and names itself in what the sandbox prints", () => {
    const host = getSandboxHost();
    expect(host.dataDirs).toEqual(["/var/lib/arkwarden"]);
    expect(host.label).toBe("arkwarden");
  });

  it("seals the agent config trees and the harness's files, creating the trees first", () => {
    const gate = join(tempDir, "arkwarden-pretool-gate.mjs");
    writeFileSync(gate, "x");
    const sealed = getSandboxHost().sealedPaths?.(tempDir) ?? [];
    expect(sealed).toEqual(
      expect.arrayContaining([
        gate,
        join(tempDir, ".claude"),
        join(tempDir, ".config", "opencode"),
        join(tempDir, ".claude.json"),
        join(tempDir, ".gitconfig"),
      ]),
    );
  });

  it("refuses the launch when an agent config tree cannot be made safe", () => {
    mkdirSync(join(tempDir, ".config"));
    writeFileSync(join(tempDir, ".config", "opencode"), "not a directory");
    expect(() => getSandboxHost().sealedPaths?.(tempDir)).toThrow(/cannot be sealed/);
  });

  it("hides the git askpass directories, whose scripts carry a live token code", () => {
    const askpass = mkdtempSync(join(tempDir, ASKPASS_DIR_PREFIX));
    mkdirSync(join(tempDir, "arkwarden-other"));
    expect(getSandboxHost().hiddenPaths?.(tempDir)).toEqual([askpass]);
  });

  it("points a refused host at the config file, or at the workflow input for a withheld one", () => {
    const host = getSandboxHost();
    const refused = host.egressRefusedMessage?.("pkgs.corp.example.com", "not-allowed") ?? "";
    expect(refused).toContain("refused pkgs.corp.example.com (not-allowed)");
    expect(refused).toContain("shell_network_allow in .arkwarden.yml on the base branch");
    const withheld = host.egressRefusedMessage?.("github.com", "not-allowed") ?? "";
    expect(withheld).toContain("shell_network_restore input");
    expect(withheld).not.toContain(".arkwarden.yml");
  });

  it("words the opt-out, the scoped proxy and the open network for this product", () => {
    const host = getSandboxHost();
    expect(host.networkOptOutHint).toContain("shell_network: open");
    expect(host.scopedEgressStartedMessage?.(4)).toContain("4 allow-listed hosts");
    expect(host.openNetworkMessage).toContain(".arkwarden.yml sets shell_network: open");
  });
});

describe("the shell's network before the run's policy is set", () => {
  it("is the default allow-list, not an empty one", () => {
    const policy = shellNetworkPolicy();
    expect(policy.mode).toBe("allowlist");
    expect(policy.hosts).toEqual([...DEFAULT_SHELL_NETWORK_HOSTS]);
  });
});
