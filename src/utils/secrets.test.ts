import { afterEach, describe, expect, it } from "vitest";
import {
  filterEnv,
  isSensitiveEnvName,
  resolveEnv,
  setEnvAllowlist,
} from "#app/utils/secrets";

// keys this suite injects into process.env — cleaned up after each test so we
// don't leak state into other tests sharing the worker.
const INJECTED = [
  "GITHUB_WORKSPACE",
  "GITHUB_REPOSITORY",
  "GITHUB_TOKEN",
  "GITHUB_FUTURE_UNKNOWN_VAR",
  "RUNNER_TEMP",
  "ANTHROPIC_API_KEY",
  "MY_CUSTOM_VALUE",
  "INPUT_MODULE_FETCH_TOKEN",
  "INPUT_REGISTRY_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "TF_TOKEN_app_terraform_io",
];

afterEach(() => {
  for (const k of INJECTED) delete process.env[k];
  // reset any user allowlist set during a test
  setEnvAllowlist("");
});

describe("isSensitiveEnvName", () => {
  it("flags _KEY/_SECRET/_TOKEN/_PASSWORD/_CREDENTIAL suffixes", () => {
    expect(isSensitiveEnvName("ANTHROPIC_API_KEY")).toBe(true);
    expect(isSensitiveEnvName("GITHUB_TOKEN")).toBe(true);
    expect(isSensitiveEnvName("VERCEL_AUTOMATION_BYPASS_SECRET")).toBe(true);
    expect(isSensitiveEnvName("GITHUB_WORKSPACE")).toBe(false);
  });

  it("flags secret-bearing prefixes the suffix patterns miss", () => {
    // ends in _URL, but with its _TOKEN sibling it mints OIDC tokens
    expect(isSensitiveEnvName("ACTIONS_ID_TOKEN_REQUEST_URL")).toBe(true);
    // terraform per-host registry credential — token is a prefix, not a suffix
    expect(isSensitiveEnvName("TF_TOKEN_app_terraform_io")).toBe(true);
    // can carry an http.<host>.extraheader Basic auth value
    expect(isSensitiveEnvName("GIT_CONFIG_VALUE_0")).toBe(true);
    // the matching key half is not secret-bearing and stays allowed
    expect(isSensitiveEnvName("GIT_CONFIG_KEY_0")).toBe(false);
  });
});

describe("filterEnv GITHUB_* exact allowlist (fail-closed)", () => {
  it("passes through known runner context vars", () => {
    process.env.GITHUB_WORKSPACE = "/work";
    process.env.GITHUB_REPOSITORY = "infraweaver-io/infraweaver-action";
    process.env.RUNNER_TEMP = "/tmp/runner";
    const env = filterEnv();
    expect(env.GITHUB_WORKSPACE).toBe("/work");
    expect(env.GITHUB_REPOSITORY).toBe("infraweaver-io/infraweaver-action");
    expect(env.RUNNER_TEMP).toBe("/tmp/runner");
  });

  it("drops an unknown GITHUB_* var that is not in the exact allowlist", () => {
    process.env.GITHUB_FUTURE_UNKNOWN_VAR = "leak-me";
    expect(filterEnv().GITHUB_FUTURE_UNKNOWN_VAR).toBeUndefined();
  });

  it("drops GITHUB_TOKEN even though it shares the GITHUB_ prefix", () => {
    process.env.GITHUB_TOKEN = "ghs_secret";
    expect(filterEnv().GITHUB_TOKEN).toBeUndefined();
  });

  it("drops obviously sensitive vars", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-xxx";
    expect(filterEnv().ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("drops arbitrary non-allowlisted vars by default", () => {
    process.env.MY_CUSTOM_VALUE = "x";
    expect(filterEnv().MY_CUSTOM_VALUE).toBeUndefined();
  });

  it("honors an explicit user allowlist opt-in", () => {
    process.env.MY_CUSTOM_VALUE = "x";
    process.env.GITHUB_FUTURE_UNKNOWN_VAR = "y";
    setEnvAllowlist("MY_CUSTOM_VALUE\nGITHUB_FUTURE_UNKNOWN_VAR");
    const env = filterEnv();
    expect(env.MY_CUSTOM_VALUE).toBe("x");
    expect(env.GITHUB_FUTURE_UNKNOWN_VAR).toBe("y");
  });

  it("lets the user allowlist opt a sensitive-named var back in", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-xxx";
    setEnvAllowlist("ANTHROPIC_API_KEY");
    expect(filterEnv().ANTHROPIC_API_KEY).toBe("sk-ant-xxx");
  });

  it("passes through safe prefixes (RUNNER_*, JAVA_HOME_*)", () => {
    process.env.RUNNER_TEMP = "/tmp/runner";
    const env = filterEnv();
    expect(env.RUNNER_TEMP).toBe("/tmp/runner");
  });
});

describe("resolveEnv", () => {
  it("passes non-secret vars through for 'inherit', including ones restricted would drop", () => {
    process.env.MY_CUSTOM_VALUE = "x";
    process.env.GITHUB_FUTURE_UNKNOWN_VAR = "y";
    const env = resolveEnv("inherit");
    // inherit's purpose: widen the surface beyond the restricted allowlist
    expect(env.MY_CUSTOM_VALUE).toBe("x");
    expect(env.GITHUB_FUTURE_UNKNOWN_VAR).toBe("y");
    expect(filterEnv().MY_CUSTOM_VALUE).toBeUndefined();
  });

  it("still denies secrets for 'inherit' — no shell mode exposes a credential", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-xxx";
    process.env.INPUT_MODULE_FETCH_TOKEN = "ghp_secret";
    process.env.INPUT_REGISTRY_TOKEN = "reg_secret";
    process.env.GITHUB_TOKEN = "ghs_secret";
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = "https://oidc.example";
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "oidc_secret";
    process.env.TF_TOKEN_app_terraform_io = "tfr_secret";
    const env = resolveEnv("inherit");
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.INPUT_MODULE_FETCH_TOKEN).toBeUndefined();
    expect(env.INPUT_REGISTRY_TOKEN).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.ACTIONS_ID_TOKEN_REQUEST_URL).toBeUndefined();
    expect(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBeUndefined();
    expect(env.TF_TOKEN_app_terraform_io).toBeUndefined();
  });

  it("lets the user allowlist opt a var back in under 'inherit'", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-xxx";
    setEnvAllowlist("ANTHROPIC_API_KEY");
    expect(resolveEnv("inherit").ANTHROPIC_API_KEY).toBe("sk-ant-xxx");
  });

  it("filters for 'restricted' and for the undefined default", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-xxx";
    expect(resolveEnv("restricted").ANTHROPIC_API_KEY).toBeUndefined();
    expect(resolveEnv(undefined).ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("merges a custom env object over the restricted base", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-xxx";
    process.env.GITHUB_WORKSPACE = "/work";
    const env = resolveEnv({ EXTRA_VAR: "1" });
    expect(env.EXTRA_VAR).toBe("1");
    expect(env.GITHUB_WORKSPACE).toBe("/work"); // restricted base survives
    expect(env.ANTHROPIC_API_KEY).toBeUndefined(); // secrets still filtered
  });
});
