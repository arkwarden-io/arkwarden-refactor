// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { ciContextFromEnv, detectHost } from "#app/host/detect";

describe("detectHost", () => {
  it("recognises GitHub Actions and Azure Pipelines", () => {
    expect(detectHost({ GITHUB_ACTIONS: "true" })).toBe("github");
    expect(detectHost({ TF_BUILD: "True" })).toBe("azure-devops");
    expect(detectHost({ TF_BUILD: "true" })).toBe("azure-devops");
  });

  it("recognises GitLab CI and Bitbucket Pipelines", () => {
    expect(detectHost({ GITLAB_CI: "true" })).toBe("gitlab");
    expect(detectHost({ BITBUCKET_PIPELINE_UUID: "{1234-abcd}" })).toBe("bitbucket");
    expect(detectHost({ GITLAB_CI: "false" })).toBeUndefined();
    expect(detectHost({ BITBUCKET_PIPELINE_UUID: "" })).toBeUndefined();
  });

  it("takes an Azure Pipelines job for Azure, whatever repository it builds", () => {
    // Azure Pipelines can build a Bitbucket repository: the CI is still Azure Pipelines
    const env = { TF_BUILD: "True", BUILD_REPOSITORY_PROVIDER: "Bitbucket" };
    expect(detectHost(env)).toBe("azure-devops");
    expect(() => ciContextFromEnv(env)).toThrow(/not TfsGit/);
  });

  it("prefers GitHub when both are set", () => {
    expect(detectHost({ GITHUB_ACTIONS: "true", TF_BUILD: "True" })).toBe("github");
  });

  it("returns nothing off CI", () => {
    expect(detectHost({})).toBeUndefined();
    expect(detectHost({ GITHUB_ACTIONS: "false", TF_BUILD: "False" })).toBeUndefined();
    expect(ciContextFromEnv({ CI: "true" })).toBeUndefined();
  });

  it("refuses GitLab and Bitbucket by name until they have an adapter", () => {
    expect(() => ciContextFromEnv({ GITLAB_CI: "true" })).toThrow(/GitLab CI is detected/);
    expect(() => ciContextFromEnv({ BITBUCKET_PIPELINE_UUID: "{u}" })).toThrow(
      /Bitbucket Pipelines is detected/,
    );
  });

  it("builds the context of the detected host", () => {
    expect(() => ciContextFromEnv({ GITHUB_ACTIONS: "true" })).toThrow(/GITHUB_REPOSITORY/);
    expect(() => ciContextFromEnv({ TF_BUILD: "True" })).toThrow(/Build.Repository.Provider/);
  });
});
