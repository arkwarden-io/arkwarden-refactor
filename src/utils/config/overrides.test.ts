import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyOverrides,
  DENIED_OVERRIDE_NAMES,
  isDeniedOverride,
  parseOverrides,
} from "#app/utils/config/overrides";
import { isCiRun } from "#app/utils/processEnv";

vi.mock("@actions/core", () => ({
  setSecret: vi.fn(),
}));

import * as core from "@actions/core";

const setSecretMock = vi.mocked(core.setSecret);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("parseOverrides", () => {
  it("returns an empty object for empty or whitespace input", () => {
    expect(parseOverrides("")).toEqual({});
    expect(parseOverrides("   \n\t ")).toEqual({});
  });

  it("parses a valid JSON object of string values", () => {
    expect(parseOverrides('{"A":"1","B":""}')).toEqual({ A: "1", B: "" });
  });

  it("throws on invalid JSON", () => {
    expect(() => parseOverrides("{nope")).toThrow(/invalid UNSAFE_OVERRIDES: not valid JSON/);
  });

  it("throws on non-object JSON", () => {
    expect(() => parseOverrides('"string"')).toThrow(/must be a JSON object/);
    expect(() => parseOverrides("null")).toThrow(/must be a JSON object/);
    expect(() => parseOverrides('["a"]')).toThrow(/must be a JSON object/);
  });

  it("throws when a value is not a string", () => {
    expect(() => parseOverrides('{"A":42}')).toThrow(/key "A" must have a string value/);
  });
});

describe("applyOverrides", () => {
  it("applies overrides, masks values, and strips the raw input var", () => {
    const env: NodeJS.ProcessEnv = { UNSAFE_OVERRIDES: '{"MY_KEY":"secret-value"}' };

    const result = applyOverrides({ raw: '{"MY_KEY":"secret-value"}', env });

    expect(result).toEqual({ applied: ["MY_KEY"], denied: [] });
    expect(env.MY_KEY).toBe("secret-value");
    expect(env.UNSAFE_OVERRIDES).toBeUndefined();
    expect(setSecretMock).toHaveBeenCalledWith("secret-value");
  });

  it("refuses denied names while applying the rest", () => {
    const env: NodeJS.ProcessEnv = {};

    const result = applyOverrides({
      raw: '{"GITHUB_TOKEN":"stolen","ANTHROPIC_API_KEY":"sk-test"}',
      env,
    });

    expect(result.denied).toEqual(["GITHUB_TOKEN"]);
    expect(result.applied).toEqual(["ANTHROPIC_API_KEY"]);
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBe("sk-test");
  });

  it("does not register empty values as secrets", () => {
    const env: NodeJS.ProcessEnv = {};

    const result = applyOverrides({ raw: '{"EMPTY":""}', env });

    expect(result.applied).toEqual(["EMPTY"]);
    expect(env.EMPTY).toBe("");
    expect(setSecretMock).not.toHaveBeenCalled();
  });

  it("denies the names that redirect credentials or code, and keeps the testing ones", () => {
    for (const name of [
      "API_ALLOWED_HOSTS",
      "GITHUB_OIDC_AUDIENCE",
      "NPM_REGISTRY",
      "NODE_OPTIONS",
      "PATH",
      "GITHUB_APP_ID",
      "GITHUB_PRIVATE_KEY",
      "ARKWARDEN_MODEL_PROXY_ALLOWED_HOSTS",
    ]) {
      expect(DENIED_OVERRIDE_NAMES.has(name)).toBe(true);
    }
    // the e2e use case: a provider key and a staging backend stay overridable
    expect(DENIED_OVERRIDE_NAMES.has("ANTHROPIC_API_KEY")).toBe(false);
    expect(DENIED_OVERRIDE_NAMES.has("API_URL")).toBe(false);
  });

  it("denies redirecting variables by family and by case, not just by exact name", () => {
    for (const name of [
      "GITHUB_API_URL",
      "GITHUB_SERVER_URL",
      "GITHUB_GRAPHQL_URL",
      "github_api_url",
      "ACTIONS_ID_TOKEN_REQUEST_URL",
      "GIT_ASKPASS",
      "GIT_SSH_COMMAND",
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "NODE_EXTRA_CA_CERTS",
      "NPM_CONFIG_REGISTRY",
      "npm_config_registry",
      "LD_PRELOAD",
      "HTTP_PROXY",
      "https_proxy",
      "No_Proxy",
      "ALL_PROXY",
      "SSL_CERT_FILE",
      "ENV",
      "env",
      "Path",
    ]) {
      expect(isDeniedOverride(name), name).toBe(true);
    }
  });

  it("denies the action's own inputs, CI and the runner and scanner locations", () => {
    for (const name of [
      "INPUT_SHELL",
      "INPUT_PUSH",
      "INPUT_TOKEN",
      "INPUT_API_TOKEN",
      "input_shell",
      "CI",
      "ci",
      "RUNNER_TEMP",
      "RUNNER_TOOL_CACHE",
      "TFLINT_PLUGIN_DIR",
      "TFLINT_CONFIG_FILE",
      "TF_PLUGIN_CACHE_DIR",
      "TF_CLI_ARGS",
      "TF_CLI_ARGS_init",
    ]) {
      expect(isDeniedOverride(name), name).toBe(true);
    }
  });

  it("denies shell and interpreter start-up variables that make a child load code", () => {
    for (const name of [
      "SHELLOPTS",
      "BASHOPTS",
      "PS4",
      "PROMPT_COMMAND",
      "BASH_FUNC_jq%%",
      "PYTHONHOME",
      "PYTHONUSERBASE",
      "PERL5OPT",
      "PERL5LIB",
      "RUBYOPT",
      "RUBYLIB",
      "JAVA_TOOL_OPTIONS",
      "_JAVA_OPTIONS",
      "JDK_JAVA_OPTIONS",
      "GOFLAGS",
      "shellopts",
    ]) {
      expect(isDeniedOverride(name), name).toBe(true);
    }
    const env: NodeJS.ProcessEnv = {};
    const result = applyOverrides({
      raw: '{"SHELLOPTS":"xtrace","PS4":"$(id)","ANTHROPIC_API_KEY":"sk-test"}',
      env,
    });
    expect(result.denied).toEqual(["SHELLOPTS", "PS4"]);
    expect(env.SHELLOPTS).toBeUndefined();
  });

  it("refuses INPUT_SHELL and CI while applying the rest", () => {
    const env: NodeJS.ProcessEnv = { CI: "true" };
    const result = applyOverrides({
      raw: '{"INPUT_SHELL":"enabled","CI":"false","ANTHROPIC_API_KEY":"sk-test"}',
      env,
    });
    expect(result.denied).toEqual(["INPUT_SHELL", "CI"]);
    expect(result.applied).toEqual(["ANTHROPIC_API_KEY"]);
    expect(env.CI).toBe("true");
    expect(env.INPUT_SHELL).toBeUndefined();
  });

  it("denies the Azure Pipelines agent's CI signal and its own variable families", () => {
    for (const name of [
      "TF_BUILD",
      "tf_build",
      "SYSTEM_ACCESSTOKEN",
      "SYSTEM_COLLECTIONURI",
      "SYSTEM_PULLREQUEST_ISFORK",
      "AGENT_TEMPDIRECTORY",
      "BUILD_REPOSITORY_ID",
      "BUILD_SOURCESDIRECTORY",
      "system_accesstoken",
    ]) {
      expect(isDeniedOverride(name), name).toBe(true);
    }
  });

  it("cannot clear TF_BUILD, so an Azure Pipelines run stays a CI run", () => {
    const names = ["CI", "GITHUB_ACTIONS", "TF_BUILD"] as const;
    const saved = names.map((name) => [name, process.env[name]] as const);
    try {
      for (const name of names) delete process.env[name];
      process.env.TF_BUILD = "True";
      expect(isCiRun()).toBe(true);
      const result = applyOverrides({
        raw: '{"TF_BUILD":"False","SYSTEM_ACCESSTOKEN":"x","ANTHROPIC_API_KEY":"sk-test"}',
        env: process.env,
      });
      expect(result.denied).toEqual(["TF_BUILD", "SYSTEM_ACCESSTOKEN"]);
      expect(process.env.TF_BUILD).toBe("True");
      expect(isCiRun()).toBe(true);
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it("denies the GitLab runner's CI signal and its own variable families", () => {
    for (const name of [
      "GITLAB_CI",
      "gitlab_ci",
      "GITLAB_USER_LOGIN",
      "CI_JOB_TOKEN",
      "CI_SERVER_URL",
      "CI_API_V4_URL",
      "CI_PIPELINE_SOURCE",
      "CI_MERGE_REQUEST_TARGET_BRANCH_NAME",
      "CI_MERGE_REQUEST_SOURCE_PROJECT_ID",
      "ci_project_id",
    ]) {
      expect(isDeniedOverride(name), name).toBe(true);
    }
  });

  it("cannot clear GITLAB_CI, so a GitLab run stays a CI run", () => {
    const names = ["CI", "GITHUB_ACTIONS", "TF_BUILD", "GITLAB_CI"] as const;
    const saved = names.map((name) => [name, process.env[name]] as const);
    try {
      for (const name of names) delete process.env[name];
      process.env.GITLAB_CI = "true";
      expect(isCiRun()).toBe(true);
      const result = applyOverrides({
        raw: '{"GITLAB_CI":"false","CI_PIPELINE_SOURCE":"push","ANTHROPIC_API_KEY":"sk-test"}',
        env: process.env,
      });
      expect(result.denied).toEqual(["GITLAB_CI", "CI_PIPELINE_SOURCE"]);
      expect(process.env.GITLAB_CI).toBe("true");
      expect(process.env.CI_PIPELINE_SOURCE).toBeUndefined();
      expect(isCiRun()).toBe(true);
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it("still allows provider keys, model settings and a staging API_URL", () => {
    for (const name of [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ARKWARDEN_MODEL",
      "LOG_LEVEL",
      "API_URL",
      "MY_KEY",
      "TF_VAR_region",
      "TF_LOG",
      "GOOGLE_API_KEY",
      "GEMINI_API_KEY",
    ]) {
      expect(isDeniedOverride(name), name).toBe(false);
    }
  });

  it("refuses a lower-case proxy override while applying the rest", () => {
    const env: NodeJS.ProcessEnv = {};
    const result = applyOverrides({
      raw: '{"https_proxy":"http://evil.example","ANTHROPIC_API_KEY":"sk-test"}',
      env,
    });
    expect(result.denied).toEqual(["https_proxy"]);
    expect(result.applied).toEqual(["ANTHROPIC_API_KEY"]);
    expect(env.https_proxy).toBeUndefined();
  });

  it("denies every name on the deny list", () => {
    const raw = JSON.stringify(
      Object.fromEntries(Array.from(DENIED_OVERRIDE_NAMES, (name) => [name, "x"])),
    );
    const env: NodeJS.ProcessEnv = {};

    const result = applyOverrides({ raw, env });

    expect(result.applied).toEqual([]);
    expect(result.denied.sort()).toEqual(Array.from(DENIED_OVERRIDE_NAMES).sort());
    expect(setSecretMock).not.toHaveBeenCalled();
  });
});
