// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { gitlabCiContext } from "#app/host/gitlab/context";
import { CiContextError } from "#app/host/types";

/** Values shaped like the "Predefined CI/CD variables reference" examples for a merge request pipeline. */
const MR: Record<string, string | undefined> = {
  GITLAB_CI: "true",
  CI_SERVER_URL: "https://gitlab.com",
  CI_API_V4_URL: "https://gitlab.com/api/v4",
  CI_PROJECT_ID: "4242",
  CI_PROJECT_PATH: "fabrikam/platform/infra",
  CI_PROJECT_DIR: "/builds/fabrikam/platform/infra",
  CI_PIPELINE_ID: "9001",
  CI_PIPELINE_IID: "17",
  CI_JOB_ID: "31337",
  CI_JOB_URL: "https://gitlab.com/fabrikam/platform/infra/-/jobs/31337",
  CI_COMMIT_SHA: "a".repeat(40),
  CI_COMMIT_REF_NAME: "feature",
  CI_PIPELINE_SOURCE: "merge_request_event",
  CI_MERGE_REQUEST_IID: "22",
  CI_MERGE_REQUEST_PROJECT_ID: "4242",
  CI_MERGE_REQUEST_PROJECT_PATH: "fabrikam/platform/infra",
  CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "4242",
  CI_MERGE_REQUEST_SOURCE_PROJECT_PATH: "fabrikam/platform/infra",
  CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "feature",
  CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "main",
  GITLAB_USER_LOGIN: "raisa",
};

describe("gitlabCiContext", () => {
  it("reads a merge request pipeline", () => {
    expect(gitlabCiContext(MR)).toEqual({
      host: "gitlab",
      serverUrl: "https://gitlab.com",
      apiUrl: "https://gitlab.com/api/v4",
      // the namespace keeps its nesting; the numeric id is the stable one
      repo: { owner: "fabrikam/platform", name: "infra", id: "4242" },
      run: {
        id: "31337",
        attempt: 1,
        number: "17",
        url: "https://gitlab.com/fabrikam/platform/infra/-/jobs/31337",
      },
      commit: { sha: "a".repeat(40), ref: "refs/merge-requests/22/head" },
      event: { kind: "pull_request", name: "merge_request_event" },
      pullRequest: {
        number: 22,
        baseRef: "main",
        headRef: "feature",
        // a plain merge request pipeline checks out the head of the source branch
        headSha: "a".repeat(40),
        isFork: false,
      },
      actor: "raisa",
      workspace: "/builds/fabrikam/platform/infra",
      tempDir: "/builds/fabrikam/platform/infra",
    });
  });

  it("has no head sha of its own in a merged results pipeline unless GitLab names it", () => {
    const merged = { ...MR, CI_MERGE_REQUEST_EVENT_TYPE: "merged_result" };
    expect(gitlabCiContext(merged).pullRequest?.headSha).toBeUndefined();
    expect(
      gitlabCiContext({ ...merged, CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: "b".repeat(40) }).pullRequest
        ?.headSha,
    ).toBe("b".repeat(40));
  });

  it("calls a merge request from another project a fork, from either side", () => {
    // the pipeline runs in the parent project
    expect(
      gitlabCiContext({ ...MR, CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "7" }).pullRequest?.isFork,
    ).toBe(true);
    // the pipeline runs in the fork itself
    expect(
      gitlabCiContext({
        ...MR,
        CI_PROJECT_ID: "7",
        CI_PROJECT_PATH: "mallory/infra",
        CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "7",
        CI_MERGE_REQUEST_SOURCE_PROJECT_PATH: "mallory/infra",
      }).pullRequest?.isFork,
    ).toBe(true);
  });

  it("decides fork-ness from the project ids, not the paths", () => {
    // a source path that reads as this project does not make it one
    expect(
      gitlabCiContext({ ...MR, CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "7" }).pullRequest?.isFork,
    ).toBe(true);
    expect(
      gitlabCiContext({ ...MR, CI_MERGE_REQUEST_SOURCE_PROJECT_PATH: "renamed/infra" }).pullRequest
        ?.isFork,
    ).toBe(false);
  });

  it("does not call a merge request a non-fork unless the environment says so", () => {
    for (const missing of ["CI_MERGE_REQUEST_SOURCE_PROJECT_ID", "CI_MERGE_REQUEST_PROJECT_ID"]) {
      expect(
        gitlabCiContext({ ...MR, [missing]: undefined }).pullRequest?.isFork,
        missing,
      ).toBeUndefined();
    }
    for (const bad of ["", " ", "abc"]) {
      expect(
        gitlabCiContext({ ...MR, CI_MERGE_REQUEST_SOURCE_PROJECT_ID: bad }).pullRequest?.isFork,
      ).toBeUndefined();
    }
  });

  it("reads a branch pipeline and a tag pipeline", () => {
    const push = {
      ...MR,
      CI_PIPELINE_SOURCE: "push",
      CI_MERGE_REQUEST_IID: undefined,
      CI_COMMIT_REF_NAME: "main",
    };
    const ctx = gitlabCiContext(push);
    expect(ctx.pullRequest).toBeUndefined();
    expect(ctx.event).toEqual({ kind: "push", name: "push" });
    expect(ctx.commit.ref).toBe("refs/heads/main");
    expect(gitlabCiContext({ ...push, CI_COMMIT_TAG: "v1" }).commit.ref).toBe("refs/tags/v1");
    expect(gitlabCiContext({ ...push, CI_PIPELINE_SOURCE: "schedule" }).event.kind).toBe(
      "schedule",
    );
    expect(gitlabCiContext({ ...push, CI_PIPELINE_SOURCE: "web" }).event.kind).toBe("manual");
    expect(gitlabCiContext({ ...push, CI_PIPELINE_SOURCE: "chat" }).event.kind).toBe("other");
  });

  it("refuses a self-managed server: the token goes to GitLab.com only", () => {
    expect(() =>
      gitlabCiContext({
        ...MR,
        CI_SERVER_URL: "https://gitlab.example.com",
        CI_API_V4_URL: "https://gitlab.example.com/api/v4",
      }),
    ).toThrow(/only GitLab\.com is supported/);
    expect(() => gitlabCiContext({ ...MR, CI_API_V4_URL: "https://evil.example/api/v4" })).toThrow(
      CiContextError,
    );
  });

  it("names a missing variable and a merge request event without a merge request", () => {
    expect(() => gitlabCiContext({ ...MR, CI_PROJECT_ID: undefined })).toThrow(/CI_PROJECT_ID/);
    expect(() => gitlabCiContext({ ...MR, CI_MERGE_REQUEST_IID: undefined })).toThrow(
      /CI_MERGE_REQUEST_IID/,
    );
    expect(() => gitlabCiContext({ ...MR, CI_MERGE_REQUEST_IID: "abc" })).toThrow(/not a number/);
    expect(() => gitlabCiContext({ ...MR, CI_PROJECT_PATH: "infra" })).toThrow(/namespace/);
  });

  it("takes the commit from CI_COMMIT_SHA in a detached pipeline, where GitLab.com sets the source branch SHA empty", () => {
    // as a GitLab.com shared runner set them on a merge request pipeline, 2026-12-12 (scrubbed)
    const live = {
      ...MR,
      CI: "true",
      CI_MERGE_REQUEST_EVENT_TYPE: "detached",
      CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: "",
      CI_MERGE_REQUEST_TARGET_BRANCH_SHA: "",
      CI_MERGE_REQUEST_DIFF_BASE_SHA: "b".repeat(40),
      CI_COMMIT_BRANCH: undefined,
    };
    expect(gitlabCiContext(live).pullRequest).toEqual({
      number: 22,
      baseRef: "main",
      headRef: "feature",
      headSha: "a".repeat(40),
      isFork: false,
    });
  });
});
