// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { required } from "#app/host/env";

describe("required", () => {
  it("names the host the variable belongs to and every supported host", () => {
    const hosts = "GitHub Actions, Azure Pipelines, GitLab CI, Bitbucket Pipelines";
    expect(() => required({}, "GITHUB_REPOSITORY")).toThrow(
      `GITHUB_REPOSITORY is not set; this does not look like a job on GitHub Actions (supported hosts: ${hosts})`,
    );
    expect(() => required({}, "CI_PROJECT_ID")).toThrow(/like a job on GitLab CI/);
    expect(() => required({}, "BITBUCKET_REPO_UUID")).toThrow(/like a job on Bitbucket Pipelines/);
    expect(() => required({}, "BUILD_BUILDID")).toThrow(/like a job on Azure Pipelines/);
  });

  it("returns a set value and refuses an empty one", () => {
    expect(required({ GITHUB_SHA: "abc" }, "GITHUB_SHA")).toBe("abc");
    expect(() => required({ GITHUB_SHA: "" }, "GITHUB_SHA")).toThrow(/not set/);
  });
});
