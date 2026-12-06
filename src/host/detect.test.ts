// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { ciContextFromEnv, detectHost } from "#app/host/detect";

describe("detectHost", () => {
  it("recognises GitHub Actions and Azure Pipelines", () => {
    expect(detectHost({ GITHUB_ACTIONS: "true" })).toBe("github");
    expect(detectHost({ TF_BUILD: "True" })).toBe("azure-devops");
    expect(detectHost({ TF_BUILD: "true" })).toBe("azure-devops");
  });

  it("prefers GitHub when both are set", () => {
    expect(detectHost({ GITHUB_ACTIONS: "true", TF_BUILD: "True" })).toBe("github");
  });

  it("returns nothing off CI", () => {
    expect(detectHost({})).toBeUndefined();
    expect(detectHost({ GITHUB_ACTIONS: "false", TF_BUILD: "False" })).toBeUndefined();
    expect(ciContextFromEnv({ CI: "true" })).toBeUndefined();
  });

  it("builds the context of the detected host", () => {
    expect(() => ciContextFromEnv({ GITHUB_ACTIONS: "true" })).toThrow(/GITHUB_REPOSITORY/);
    expect(() => ciContextFromEnv({ TF_BUILD: "True" })).toThrow(/Build.Repository.Provider/);
  });
});
