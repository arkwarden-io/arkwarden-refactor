// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import type { AzureDevOpsClientOptions } from "#app/host/azureDevOps/client";
import {
  type GateReport,
  reportGateToAzureDevOps,
  SUMMARY_PROPERTY,
} from "#app/host/azureDevOps/gateReport";
import type { CiLog, GitHostClient, HostThread, NewStatus, NewThread } from "#app/host/types";

const PR_ENV = {
  TF_BUILD: "True",
  BUILD_REPOSITORY_PROVIDER: "TfsGit",
  SYSTEM_COLLECTIONURI: "https://dev.azure.com/fabrikam/",
  SYSTEM_TEAMPROJECT: "Fabrikam Fiber",
  SYSTEM_TEAMPROJECTID: "6ce954b1-ce1f-45d1-b94d-e6bf2464ba2c",
  BUILD_REPOSITORY_ID: "3411ebc1-d5aa-464f-9615-0b527bc66719",
  BUILD_REPOSITORY_NAME: "infra",
  BUILD_BUILDID: "4711",
  BUILD_SOURCEVERSION: "a".repeat(40),
  BUILD_SOURCEBRANCH: "refs/pull/22/merge",
  BUILD_REASON: "PullRequest",
  BUILD_SOURCESDIRECTORY: "/agent/_work/1/s",
  AGENT_TEMPDIRECTORY: "/agent/_work/_temp",
  SYSTEM_PULLREQUEST_PULLREQUESTID: "22",
  SYSTEM_PULLREQUEST_SOURCEBRANCH: "refs/heads/feature",
  SYSTEM_PULLREQUEST_TARGETBRANCH: "refs/heads/main",
  SYSTEM_PULLREQUEST_ISFORK: "False",
  SYSTEM_ACCESSTOKEN: "job-token",
};

const REPORT: GateReport = {
  verdict: "fail",
  posture: "action-required",
  concerns: 3,
  line: "arkwarden: action-required — 3 open concerns",
  markdown: "# Assessment\n\n3 concerns",
};

function recorder(threads: HostThread[] = []) {
  const lines: string[] = [];
  const files: Record<string, string> = {};
  const statuses: NewStatus[] = [];
  const created: NewThread[] = [];
  const resolved: number[] = [];
  const options: AzureDevOpsClientOptions[] = [];
  const log: CiLog = {
    info: (m) => lines.push(`info ${m}`),
    warning: (m) => lines.push(`warning ${m}`),
    error: (m) => lines.push(`error ${m}`),
    setSecret: (v) => lines.push(`secret ${v}`),
    setOutput: (n, v) => lines.push(`output ${n}=${v}`),
    uploadSummary: (p) => lines.push(`summary ${p}`),
  };
  const client = (o: AzureDevOpsClientOptions): GitHostClient => {
    options.push(o);
    return {
      host: "azure-devops",
      capabilities: {
        threads: true,
        atomicReview: false,
        threadProperties: true,
        labels: true,
        resolveThreads: true,
        commitStatuses: false,
        prLabelsOnCreate: true,
        statusDescriptionMax: undefined,
        reviewersByLogin: false,
        pullRequestHeadRef: false,
      },
      getRepository: async () => ({ defaultBranch: "main", isPrivate: true }),
      getPullRequest: async () => {
        throw new Error("unused");
      },
      listChangedFiles: async () => [],
      listThreads: async () => threads,
      createThread: async (_n, t) => {
        created.push(t);
        return 900;
      },
      replyToThread: async () => {},
      setThreadResolved: async (_n, id, r) => {
        if (r) resolved.push(id);
      },
      setStatus: async (_n, s) => {
        statuses.push(s);
      },
    };
  };
  const deps = (env: Record<string, string | undefined>) => ({
    env,
    log,
    client,
    writeFile: (p: string, t: string) => {
      files[p] = t;
    },
  });
  return { lines, files, statuses, created, resolved, options, deps };
}

const thread = (
  id: number,
  properties: Record<string, string>,
  state: "open" | "resolved" = "open",
): HostThread => ({
  id,
  state,
  anchor: undefined,
  comments: [],
  properties,
});

describe("reportGateToAzureDevOps", () => {
  it("sets outputs, uploads the summary, posts the status and a summary thread, resolves the old one", async () => {
    const r = recorder([
      thread(5, { [SUMMARY_PROPERTY]: "4700" }),
      thread(6, { [SUMMARY_PROPERTY]: "4600" }, "resolved"),
      thread(7, {}),
    ]);
    await reportGateToAzureDevOps(REPORT, r.deps(PR_ENV));

    expect(r.lines).toEqual([
      "output findings-gate=fail",
      "output posture=action-required",
      "output concerns=3",
      "summary /agent/_work/_temp/arkwarden-findings-gate.md",
      `error ${REPORT.line}`,
      "secret job-token",
    ]);
    expect(r.files["/agent/_work/_temp/arkwarden-findings-gate.md"]).toBe(REPORT.markdown);
    expect(r.options).toEqual([
      {
        baseUrl: "https://dev.azure.com/fabrikam",
        project: PR_ENV.SYSTEM_TEAMPROJECTID,
        repositoryId: PR_ENV.BUILD_REPOSITORY_ID,
        auth: { type: "bearer", token: "job-token" },
      },
    ]);
    expect(r.statuses).toEqual([
      {
        name: "findings-gate",
        state: "failure",
        description: REPORT.line,
        targetUrl: "https://dev.azure.com/fabrikam/Fabrikam%20Fiber/_build/results?buildId=4711",
      },
    ]);
    expect(r.created).toEqual([
      { body: REPORT.markdown, properties: { [SUMMARY_PROPERTY]: "4711" } },
    ]);
    expect(r.resolved).toEqual([5]);
  });

  it("maps pass to success and inconclusive to error", async () => {
    const pass = recorder();
    await reportGateToAzureDevOps({ ...REPORT, verdict: "pass" }, pass.deps(PR_ENV));
    expect(pass.statuses[0]?.state).toBe("success");
    expect(pass.lines.some((l) => l.startsWith("error"))).toBe(false);

    const unsure = recorder();
    await reportGateToAzureDevOps({ ...REPORT, verdict: "inconclusive" }, unsure.deps(PR_ENV));
    expect(unsure.statuses[0]?.state).toBe("error");
    expect(unsure.lines).toContain(`error ${REPORT.line} (inconclusive)`);
  });

  it("posts nothing on a build that is not for a pull request", async () => {
    const r = recorder();
    const env: Record<string, string | undefined> = {
      ...PR_ENV,
      BUILD_REASON: "IndividualCI",
      BUILD_SOURCEBRANCH: "refs/heads/main",
      SYSTEM_PULLREQUEST_PULLREQUESTID: undefined,
      SYSTEM_PULLREQUEST_SOURCEBRANCH: undefined,
      SYSTEM_PULLREQUEST_TARGETBRANCH: undefined,
    };
    await reportGateToAzureDevOps(REPORT, r.deps(env));
    expect(r.options).toEqual([]);
    expect(r.lines).toContain("output findings-gate=fail");
    expect(r.lines.at(-1)).toMatch(/not a pull request build/);
  });

  it("posts nothing to a fork's pull request and needs no token for it", async () => {
    const r = recorder();
    await reportGateToAzureDevOps(
      REPORT,
      r.deps({ ...PR_ENV, SYSTEM_PULLREQUEST_ISFORK: "True", SYSTEM_ACCESSTOKEN: undefined }),
    );
    expect(r.options).toEqual([]);
    expect(r.lines.at(-1)).toMatch(/fork/);
  });

  it("says how to map the token when the step did not", async () => {
    const r = recorder();
    await expect(
      reportGateToAzureDevOps(REPORT, r.deps({ ...PR_ENV, SYSTEM_ACCESSTOKEN: undefined })),
    ).rejects.toThrow(/SYSTEM_ACCESSTOKEN: \$\(System\.AccessToken\)/);
    expect(r.statuses).toEqual([]);
  });

  it("falls back to the project name and shortens a long report", async () => {
    const r = recorder();
    const long = "x".repeat(150_000);
    await reportGateToAzureDevOps(
      { ...REPORT, markdown: long },
      r.deps({ ...PR_ENV, SYSTEM_TEAMPROJECTID: undefined }),
    );
    expect(r.options[0]?.project).toBe("Fabrikam Fiber");
    const body = r.created[0]?.body ?? "";
    expect(body.length).toBe(140_000);
    expect(body).toMatch(/summary page\.$/);
    expect(r.files["/agent/_work/_temp/arkwarden-findings-gate.md"]).toBe(long);
  });
});
