// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { azureDevOpsCiContext, parseCollectionUri } from "#app/host/azureDevOps/context";
import { CiContextError } from "#app/host/types";

const BASE = {
  TF_BUILD: "True",
  BUILD_REPOSITORY_PROVIDER: "TfsGit",
  SYSTEM_COLLECTIONURI: "https://dev.azure.com/fabrikam/",
  SYSTEM_TEAMPROJECT: "Fabrikam Fiber",
  BUILD_REPOSITORY_ID: "3411ebc1-d5aa-464f-9615-0b527bc66719",
  BUILD_REPOSITORY_NAME: "infra",
  BUILD_BUILDID: "4711",
  BUILD_BUILDNUMBER: "20261206.3",
  SYSTEM_JOBATTEMPT: "2",
  BUILD_SOURCEVERSION: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  BUILD_SOURCEBRANCH: "refs/pull/22/merge",
  BUILD_REASON: "PullRequest",
  BUILD_REQUESTEDFOR: "Normal Paulk",
  BUILD_SOURCESDIRECTORY: "/agent/_work/1/s",
  AGENT_TEMPDIRECTORY: "/agent/_work/_temp",
  SYSTEM_PULLREQUEST_PULLREQUESTID: "22",
  SYSTEM_PULLREQUEST_SOURCEBRANCH: "refs/heads/users/raisa/new-feature",
  SYSTEM_PULLREQUEST_TARGETBRANCH: "refs/heads/main",
  SYSTEM_PULLREQUEST_SOURCECOMMITID: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  SYSTEM_PULLREQUEST_ISFORK: "False",
};

describe("azureDevOpsCiContext", () => {
  it("reads a pull request build", () => {
    const ctx = azureDevOpsCiContext(BASE);
    expect(ctx).toEqual({
      host: "azure-devops",
      serverUrl: "https://dev.azure.com/fabrikam",
      apiUrl: "https://dev.azure.com/fabrikam",
      repo: { owner: "fabrikam/Fabrikam Fiber", name: "infra", id: BASE.BUILD_REPOSITORY_ID },
      run: {
        id: "4711",
        attempt: 2,
        number: "20261206.3",
        url: "https://dev.azure.com/fabrikam/Fabrikam%20Fiber/_build/results?buildId=4711",
      },
      // the merge commit, not the head of the source branch
      commit: { sha: BASE.BUILD_SOURCEVERSION, ref: "refs/pull/22/merge" },
      event: { kind: "pull_request", name: "PullRequest" },
      pullRequest: {
        number: 22,
        baseRef: "main",
        headRef: "users/raisa/new-feature",
        headSha: BASE.SYSTEM_PULLREQUEST_SOURCECOMMITID,
        isFork: false,
      },
      actor: "Normal Paulk",
      workspace: "/agent/_work/1/s",
      tempDir: "/agent/_work/_temp",
    });
  });

  it.each(["", "maybe"])("leaves the fork flag unknown for %j", (flag) => {
    const ctx = azureDevOpsCiContext({ ...BASE, SYSTEM_PULLREQUEST_ISFORK: flag });
    expect(ctx.pullRequest?.isFork).toBeUndefined();
  });

  it("reports a fork pull request", () => {
    const ctx = azureDevOpsCiContext({ ...BASE, SYSTEM_PULLREQUEST_ISFORK: "True" });
    expect(ctx.pullRequest?.isFork).toBe(true);
  });

  it("reads a continuous integration build with no pull request", () => {
    const ctx = azureDevOpsCiContext({
      ...BASE,
      BUILD_REASON: "IndividualCI",
      BUILD_SOURCEBRANCH: "refs/heads/main",
      SYSTEM_PULLREQUEST_PULLREQUESTID: undefined,
      SYSTEM_PULLREQUEST_SOURCEBRANCH: undefined,
      SYSTEM_PULLREQUEST_TARGETBRANCH: undefined,
    });
    expect(ctx.event.kind).toBe("push");
    expect(ctx.pullRequest).toBeUndefined();
    expect(ctx.commit.ref).toBe("refs/heads/main");
  });

  it("defaults the attempt to 1 and the number to the build id", () => {
    const ctx = azureDevOpsCiContext({
      ...BASE,
      SYSTEM_JOBATTEMPT: undefined,
      BUILD_BUILDNUMBER: undefined,
    });
    expect(ctx.run.attempt).toBe(1);
    expect(ctx.run.number).toBe("4711");
  });

  it("maps the other build reasons", () => {
    const kind = (BUILD_REASON: string) =>
      azureDevOpsCiContext({ ...BASE, BUILD_REASON }).event.kind;
    expect(kind("Schedule")).toBe("schedule");
    expect(kind("Manual")).toBe("manual");
    expect(kind("ResourceTrigger")).toBe("other");
  });

  it("refuses a pull request build whose pull request variables are unset", () => {
    expect(() =>
      azureDevOpsCiContext({ ...BASE, SYSTEM_PULLREQUEST_PULLREQUESTID: undefined }),
    ).toThrow(/build validation policy/);
  });

  it("refuses a pipeline that builds a repository outside Azure Repos", () => {
    expect(() => azureDevOpsCiContext({ ...BASE, BUILD_REPOSITORY_PROVIDER: "GitHub" })).toThrow(
      CiContextError,
    );
    expect(() => azureDevOpsCiContext({ ...BASE, BUILD_REPOSITORY_PROVIDER: undefined })).toThrow(
      /unset/,
    );
  });

  it("names the variable that is missing", () => {
    expect(() => azureDevOpsCiContext({ ...BASE, BUILD_BUILDID: undefined })).toThrow(
      /BUILD_BUILDID/,
    );
    expect(() => azureDevOpsCiContext({ ...BASE, AGENT_TEMPDIRECTORY: "" })).toThrow(
      /AGENT_TEMPDIRECTORY/,
    );
  });
});

describe("parseCollectionUri", () => {
  it("accepts the two Azure DevOps Services forms", () => {
    expect(parseCollectionUri("https://dev.azure.com/fabrikam/")).toEqual({
      org: "fabrikam",
      baseUrl: "https://dev.azure.com/fabrikam",
    });
    expect(parseCollectionUri("https://fabrikam.visualstudio.com/")).toEqual({
      org: "fabrikam",
      baseUrl: "https://fabrikam.visualstudio.com",
    });
  });

  it.each([
    "http://dev.azure.com/fabrikam/",
    "https://tfs.contoso.local/tfs/DefaultCollection/",
    "https://dev.azure.com.evil.example/fabrikam/",
    "https://evil.example/dev.azure.com/fabrikam/",
    "https://dev.azure.com/",
    "",
  ])("refuses %s", (uri) => {
    expect(() => parseCollectionUri(uri)).toThrow(CiContextError);
  });
});
