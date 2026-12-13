import { setEnvAllowlist } from "@arkwarden/core/secrets";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shellEnv } from "#app/mcp/sandboxHost";
import { createShellEnv, isPublishCredentialName } from "#app/mcp/shellEnv";

/** every GitHub and registry credential the shell must never see */
const CREDENTIALS = [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_PAT",
  // Azure Pipelines and GitLab CI job tokens, and the GitLab write run's project access token
  "SYSTEM_ACCESSTOKEN",
  "CI_JOB_TOKEN",
  "ARKWARDEN_GITLAB_TOKEN",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "YARN_NPM_AUTH_TOKEN",
  "NPM_CONFIG__AUTH",
  "NPM_CONFIG_//registry.npmjs.org/:_authToken",
  "TWINE_USERNAME",
  "TWINE_PASSWORD",
  "TWINE_REPOSITORY_URL",
  "PYPI_TOKEN",
  "PYPI_API_TOKEN",
  "PYPI_USERNAME",
  "UV_PUBLISH_TOKEN",
  "POETRY_PYPI_TOKEN_PYPI",
  "CARGO_REGISTRY_TOKEN",
  "GEM_HOST_API_KEY",
];

afterEach(() => {
  vi.unstubAllEnvs();
  setEnvAllowlist("");
});

function stubAll(): void {
  for (const name of CREDENTIALS) vi.stubEnv(name, "canary-credential-value");
  vi.stubEnv("CI", "true");
  vi.stubEnv("PATH", "/usr/bin");
  vi.stubEnv("GITHUB_REPOSITORY", "org/repo");
  vi.stubEnv("TF_IN_AUTOMATION", "1");
}

describe("shellEnv", () => {
  it("carries no GitHub or registry credential in restricted mode", () => {
    stubAll();
    const env = shellEnv("restricted");
    for (const name of CREDENTIALS) expect(env, name).not.toHaveProperty(name);
    expect(JSON.stringify(env)).not.toContain("canary-credential-value");
    // what the shell needs still gets through
    expect(env.CI).toBe("true");
    expect(env.PATH).toBe("/usr/bin");
    expect(env.GITHUB_REPOSITORY).toBe("org/repo");
  });

  it("carries none in inherit mode either, whatever the name's suffix", () => {
    stubAll();
    const env = shellEnv("inherit");
    for (const name of CREDENTIALS) expect(env, name).not.toHaveProperty(name);
    expect(JSON.stringify(env)).not.toContain("canary-credential-value");
    // inherit keeps ordinary toolchain variables that restricted would not
    expect(env.TF_IN_AUTOMATION).toBe("1");
    expect(env.CI).toBe("true");
  });

  it("carries no Anthropic federation variable in either mode, allow-listed or not", () => {
    const names = [
      "ANTHROPIC_FEDERATION_RULE_ID",
      "ANTHROPIC_ORGANIZATION_ID",
      "ANTHROPIC_IDENTITY_TOKEN_FILE",
      "ANTHROPIC_SERVICE_ACCOUNT_ID",
      "ANTHROPIC_WORKSPACE_ID",
    ];
    for (const name of names) vi.stubEnv(name, "canary-federation-value");
    vi.stubEnv("TF_IN_AUTOMATION", "1");
    setEnvAllowlist(names.join("\n"));
    for (const mode of ["restricted", "inherit"] as const) {
      const env = shellEnv(mode);
      for (const name of names) expect(env, `${mode} ${name}`).not.toHaveProperty(name);
      expect(JSON.stringify(env)).not.toContain("canary-federation-value");
    }
    expect(shellEnv("inherit").TF_IN_AUTOMATION).toBe("1");
  });

  it("is not undone by the workflow's env allow-list", () => {
    stubAll();
    setEnvAllowlist(CREDENTIALS.join("\n"));
    for (const mode of ["restricted", "inherit"] as const) {
      const env = shellEnv(mode);
      for (const name of CREDENTIALS) expect(env, `${mode} ${name}`).not.toHaveProperty(name);
    }
  });

  it("matches names whole and case-insensitively, and leaves lookalikes alone", () => {
    expect(isPublishCredentialName("github_token")).toBe(true);
    expect(isPublishCredentialName("Twine_Password")).toBe(true);
    expect(isPublishCredentialName("System_AccessToken")).toBe(true);
    expect(isPublishCredentialName("ci_job_token")).toBe(true);
    expect(isPublishCredentialName("CI_JOB_TOKEN_SCOPE")).toBe(false);
    expect(isPublishCredentialName("MY_GITHUB_TOKEN_NAME")).toBe(false);
    expect(isPublishCredentialName("PYPIRC_PATH")).toBe(false);
    expect(isPublishCredentialName("GITHUB_REPOSITORY")).toBe(false);
    expect(isPublishCredentialName("NPM_CONFIG_REGISTRY")).toBe(false);
    expect(isPublishCredentialName("PATH")).toBe(false);
  });
});

describe("shellEnv credential file pointers", () => {
  const POINTERS = [
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_GHA_CREDS_PATH",
    "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
    "AWS_SHARED_CREDENTIALS_FILE",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AZURE_CONFIG_DIR",
    "AZURE_FEDERATED_TOKEN_FILE",
    "KUBECONFIG",
    "DOCKER_CONFIG",
    "NPM_CONFIG_USERCONFIG",
  ];

  it("drops the variables that point at a credential file, even one the workflow allow-listed", () => {
    for (const name of POINTERS) vi.stubEnv(name, "/work/gha-creds-1.json");
    vi.stubEnv("CI", "true");
    vi.stubEnv("PATH", "/usr/bin");
    setEnvAllowlist(POINTERS.join("\n"));
    for (const mode of ["restricted", "inherit"] as const) {
      const env = shellEnv(mode);
      for (const name of POINTERS) expect(env, `${mode} ${name}`).not.toHaveProperty(name);
      expect(env.CI).toBe("true");
    }
  });
});

describe("shellEnv credential documents", () => {
  it("never hands the Vertex service-account key to the shell, in either mode", () => {
    vi.stubEnv("VERTEX_SERVICE_ACCOUNT_JSON", '{"private_key":"-----BEGIN PRIVATE KEY-----"}');
    vi.stubEnv("PATH", "/usr/bin");
    for (const mode of ["restricted", "inherit"] as const) {
      expect(shellEnv(mode), mode).not.toHaveProperty("VERTEX_SERVICE_ACCOUNT_JSON");
    }
  });
});

describe("createShellEnv", () => {
  const FEDERATION = [
    "ANTHROPIC_FEDERATION_RULE_ID",
    "ANTHROPIC_ORGANIZATION_ID",
    "ANTHROPIC_IDENTITY_TOKEN_FILE",
    "ANTHROPIC_SERVICE_ACCOUNT_ID",
    "ANTHROPIC_WORKSPACE_ID",
  ];

  function stubHostVars(names: readonly string[]): void {
    for (const name of names) vi.stubEnv(name, "canary-host-value");
    vi.stubEnv("PATH", "/usr/bin");
    vi.stubEnv("TF_IN_AUTOMATION", "1");
    setEnvAllowlist(names.join("\n"));
  }

  it("drops the host's names and pointers in both modes, whatever their case, allow-listed or not", () => {
    stubHostVars(["MY_AGENT_RULE", "MY_AGENT_TOKEN_PATH"]);
    const env = createShellEnv({ names: ["my_agent_rule"], pointers: ["My_Agent_Token_Path"] });
    for (const mode of ["restricted", "inherit"] as const) {
      const got = env(mode);
      expect(got, mode).not.toHaveProperty("MY_AGENT_RULE");
      expect(got, mode).not.toHaveProperty("MY_AGENT_TOKEN_PATH");
      expect(JSON.stringify(got)).not.toContain("canary-host-value");
      expect(got.PATH).toBe("/usr/bin");
    }
    expect(env("inherit").TF_IN_AUTOMATION).toBe("1");
  });

  it("keeps what the host does not name: an empty host still drops every generic credential", () => {
    stubAll();
    stubHostVars(["MY_AGENT_RULE"]);
    setEnvAllowlist([...CREDENTIALS, "MY_AGENT_RULE", "AWS_SHARED_CREDENTIALS_FILE"].join("\n"));
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", "/work/creds");
    const env = createShellEnv({ names: [], pointers: [] });
    for (const mode of ["restricted", "inherit"] as const) {
      const got = env(mode);
      for (const name of CREDENTIALS) expect(got, `${mode} ${name}`).not.toHaveProperty(name);
      expect(got, mode).not.toHaveProperty("AWS_SHARED_CREDENTIALS_FILE");
      // a variable only the host knows is a credential is the host's to name
      expect(got.MY_AGENT_RULE, mode).toBe("canary-host-value");
    }
  });

  it("drops a host pointer that is not in `names`, and a name that is not a pointer", () => {
    stubHostVars(["ONLY_A_NAME", "ONLY_A_POINTER"]);
    const env = createShellEnv({ names: ["ONLY_A_NAME"], pointers: ["ONLY_A_POINTER"] });
    expect(env("inherit")).not.toHaveProperty("ONLY_A_NAME");
    expect(env("inherit")).not.toHaveProperty("ONLY_A_POINTER");
  });

  it("takes the host's lists as they were when it was made", () => {
    stubHostVars(["MY_AGENT_RULE", "MY_AGENT_TOKEN_PATH"]);
    const names = ["MY_AGENT_RULE"];
    const pointers = ["MY_AGENT_TOKEN_PATH"];
    const env = createShellEnv({ names, pointers });
    names.length = 0;
    pointers.length = 0;
    expect(env("inherit")).not.toHaveProperty("MY_AGENT_RULE");
    expect(env("inherit")).not.toHaveProperty("MY_AGENT_TOKEN_PATH");
  });

  it("is what this Action binds: its shellEnv drops exactly the federation variables on top", () => {
    stubAll();
    stubHostVars(FEDERATION);
    setEnvAllowlist([...CREDENTIALS, ...FEDERATION].join("\n"));
    const bound = createShellEnv({
      names: FEDERATION,
      pointers: ["ANTHROPIC_IDENTITY_TOKEN_FILE"],
    });
    const bare = createShellEnv({ names: [], pointers: [] });
    for (const mode of ["restricted", "inherit"] as const) {
      expect(shellEnv(mode), mode).toEqual(bound(mode));
      const dropped = Object.keys(bare(mode)).filter((name) => !(name in shellEnv(mode)));
      expect(dropped.sort(), mode).toEqual([...FEDERATION].sort());
    }
  });
});
