// SPDX-License-Identifier: AGPL-3.0-only
import { WIRE_LIMITS } from "@arkwarden/report-contract/limits";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  actionVersionOf,
  harnessOf,
  modelProviderOf,
  runDimensionsOf,
  runnerKindOf,
  runnerOsOf,
} from "#app/utils/cloud/runDimensions";
import packageJson from "#package.json" with { type: "json" };

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("actionVersionOf", () => {
  it("is the version of the package the Action ships in", () => {
    expect(actionVersionOf()).toBe(packageJson.version);
  });

  it("does not take the version from the environment, which a workflow can set", () => {
    vi.stubEnv("CLI_VERSION", "9.9.9");
    expect(actionVersionOf()).toBe(packageJson.version);
  });
});

describe("harnessOf", () => {
  it("names Claude Code and opencode as the Cloud lists them", () => {
    expect(harnessOf("claude")).toBe("claude-code");
    expect(harnessOf("opencode")).toBe("opencode");
  });

  it("is absent when no harness ran", () => {
    expect(harnessOf(undefined)).toBeUndefined();
  });
});

describe("modelProviderOf", () => {
  it("reads the provider from the model id's prefix", () => {
    expect(modelProviderOf("anthropic/claude-opus-5-5")).toBe("anthropic");
    expect(modelProviderOf("openai/gpt-6.3-astra")).toBe("openai");
    expect(modelProviderOf("google/gemini-4-neon")).toBe("google");
    expect(modelProviderOf("opencode/big-pickle")).toBe("opencode");
  });

  it("lower-cases and trims", () => {
    expect(modelProviderOf("  OpenAI/gpt-6-sol ")).toBe("openai");
  });

  it("names no provider for an id without one, such as a raw Bedrock or Vertex id", () => {
    expect(modelProviderOf("us.anthropic.claude-opus-5-5-v1:0")).toBeUndefined();
    expect(modelProviderOf("/model")).toBeUndefined();
    for (const model of [undefined, "", "   "]) expect(modelProviderOf(model)).toBeUndefined();
  });

  it("reports a custom OpenAI-compatible route as such, not as the organisation in its id", () => {
    expect(modelProviderOf("openai-compatible/meta-llama/Llama-4")).toBe("openai-compatible");
  });

  it("clips to the contract cap", () => {
    const provider = modelProviderOf(`${"p".repeat(200)}/model`);
    expect(provider?.length).toBe(WIRE_LIMITS.run_model_provider);
  });
});

describe("runnerKindOf", () => {
  it("passes the two kinds the contract carries", () => {
    vi.stubEnv("RUNNER_ENVIRONMENT", "github-hosted");
    expect(runnerKindOf()).toBe("github-hosted");
    vi.stubEnv("RUNNER_ENVIRONMENT", "self-hosted");
    expect(runnerKindOf()).toBe("self-hosted");
  });

  it("omits anything else, and an unset variable", () => {
    for (const value of ["", "  ", "Github-Hosted", "hosted", "larger"]) {
      vi.stubEnv("RUNNER_ENVIRONMENT", value);
      expect(runnerKindOf()).toBeUndefined();
    }
    vi.stubEnv("RUNNER_ENVIRONMENT", undefined);
    expect(runnerKindOf()).toBeUndefined();
  });
});

describe("runnerOsOf", () => {
  it("is the runner's operating system", () => {
    vi.stubEnv("RUNNER_OS", "Linux");
    expect(runnerOsOf()).toBe("Linux");
  });

  it("is absent when unset or blank", () => {
    vi.stubEnv("RUNNER_OS", "  ");
    expect(runnerOsOf()).toBeUndefined();
    vi.stubEnv("RUNNER_OS", undefined);
    expect(runnerOsOf()).toBeUndefined();
  });

  it("clips to the contract cap", () => {
    vi.stubEnv("RUNNER_OS", "x".repeat(100));
    expect(runnerOsOf()?.length).toBe(WIRE_LIMITS.run_runner_os);
  });
});

describe("runDimensionsOf", () => {
  it("carries all six when all are known", () => {
    vi.stubEnv("RUNNER_ENVIRONMENT", "self-hosted");
    vi.stubEnv("RUNNER_OS", "macOS");
    expect(
      runDimensionsOf({ model: "google/gemini-4-neon", harness: "claude", modelSource: "managed" }),
    ).toEqual({
      action_version: packageJson.version,
      harness: "claude-code",
      model_source: "managed",
      model_provider: "google",
      runner_kind: "self-hosted",
      runner_os: "macOS",
    });
  });

  it("leaves an unknown dimension out rather than sending null or an empty string", () => {
    vi.stubEnv("RUNNER_ENVIRONMENT", undefined);
    vi.stubEnv("RUNNER_OS", undefined);
    const dimensions = runDimensionsOf({});
    expect(dimensions).toEqual({ action_version: packageJson.version });
    expect(Object.values(dimensions)).not.toContain(null);
    expect(Object.values(dimensions)).not.toContain("");
  });
});
