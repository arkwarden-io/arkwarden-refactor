import { describe, expect, it } from "vitest";
import { isByokSetupError } from "#app/utils/agent/apiKeys";
import {
  decideFreeModelPolicy,
  FREE_MODEL_MARKER,
  FreeModelNotAllowedError,
  isCloudConnected,
  isFreeHostedModel,
} from "#app/utils/agent/freeModelPolicy";

describe("decideFreeModelPolicy", () => {
  it("keeps the fallback on a public repository that is not connected to Cloud", () => {
    expect(
      decideFreeModelPolicy({ allow: false, visibility: "public", cloudConnected: false }),
    ).toEqual({ allowed: true, why: "public" });
  });

  it.each(["private", "internal", undefined] as const)(
    "refuses a %s repository (unknown counts as private) without the opt-in",
    (visibility) => {
      expect(decideFreeModelPolicy({ allow: false, visibility, cloudConnected: false })).toEqual({
        allowed: false,
        why: "private",
      });
    },
  );

  it("refuses a public repository that is connected to Cloud without the opt-in", () => {
    expect(
      decideFreeModelPolicy({ allow: false, visibility: "public", cloudConnected: true }),
    ).toEqual({ allowed: false, why: "cloud" });
  });

  it.each([
    ["private", false],
    [undefined, false],
    ["public", true],
    ["private", true],
  ] as const)("allows everything with allow_free_model (%s, cloud %s)", (visibility, cloud) => {
    expect(decideFreeModelPolicy({ allow: true, visibility, cloudConnected: cloud })).toEqual({
      allowed: true,
      why: "opted-in",
    });
  });
});

describe("isCloudConnected", () => {
  it("is connected with a Cloud run token, an api_token input, or a Cloud that did not answer", () => {
    expect(
      isCloudConnected({ runToken: "tok", apiTokenInput: undefined, cloudUnreachable: false }),
    ).toBe(true);
    expect(
      isCloudConnected({ runToken: "", apiTokenInput: "akw_x", cloudUnreachable: undefined }),
    ).toBe(true);
    expect(
      isCloudConnected({ runToken: "", apiTokenInput: undefined, cloudUnreachable: true }),
    ).toBe(true);
  });

  it("is not connected with none of them (a standalone run)", () => {
    expect(
      isCloudConnected({ runToken: "", apiTokenInput: undefined, cloudUnreachable: undefined }),
    ).toBe(false);
  });
});

describe("FreeModelNotAllowedError", () => {
  it("is passed through to the PR comment like the other setup errors", () => {
    const error = new FreeModelNotAllowedError({ allowed: false, why: "private" }, undefined);
    expect(error.message.startsWith(FREE_MODEL_MARKER)).toBe(true);
    expect(isByokSetupError(error.message)).toBe(true);
  });

  it("names the three ways out and carries a one-line summary", () => {
    const error = new FreeModelNotAllowedError(
      { allowed: false, why: "cloud" },
      "openai/gpt-6.2-sol",
    );
    expect(error.message).toContain("openai/gpt-6.2-sol");
    expect(error.message).toContain("1. Set a model key");
    expect(error.message).toContain("2. Use the managed models");
    expect(error.message).toContain("3. Accept the free model");
    expect(error.summary).not.toContain("\n");
    expect(error.summary).toContain("allow_free_model: true");
  });
});

describe("isFreeHostedModel", () => {
  it.each(["opencode/big-pickle", "opencode/minimax-m2.5-free", "opencode/anything-free"])(
    "%s is free",
    (model) => expect(isFreeHostedModel(model)).toBe(true),
  );

  it.each(["anthropic/claude-opus-5-5", "opencode/claude-sonnet", "openrouter/x-free"])(
    "%s is not an OpenCode free model",
    (model) => expect(isFreeHostedModel(model)).toBe(false),
  );
});
