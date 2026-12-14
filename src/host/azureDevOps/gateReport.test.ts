// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import type { AzureDevOpsClientOptions } from "#app/host/azureDevOps/client";
import {
  azureDevOpsProjectVisibility,
  type GateReport,
  reportGateToAzureDevOps,
  SUMMARY_PROPERTY,
} from "#app/host/azureDevOps/gateReport";
import {
  type CiLog,
  type GitHostClient,
  type HostPullRequest,
  type HostThread,
  type NewStatus,
  type NewThread,
  StaleStatusError,
} from "#app/host/types";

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
  SYSTEM_PULLREQUEST_SOURCECOMMITID: "c".repeat(40),
  SYSTEM_ACCESSTOKEN: "job-token",
};

const REPORT: GateReport = {
  verdict: "fail",
  posture: "action-required",
  concerns: 3,
  line: "arkwarden: action-required — 3 open concerns",
  markdown: "# Assessment\n\n3 concerns",
};

interface RecorderOptions {
  /** what the host says about the pull request; an Error makes the read fail. */
  readonly pullRequest?: Partial<HostPullRequest> | Error;
  /** the host refuses the status (the commit is no longer the pull request's). */
  readonly staleStatus?: boolean;
}

function recorder(threads: HostThread[] = [], opts: RecorderOptions = {}) {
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
        if (opts.pullRequest instanceof Error) throw opts.pullRequest;
        return {
          number: 22,
          title: "",
          body: "",
          state: "open",
          draft: false,
          author: "",
          baseRef: "main",
          headRef: "feature",
          headSha: "c".repeat(40),
          isFork: false,
          labels: [],
          ...opts.pullRequest,
        };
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
        if (opts.staleStatus) throw new StaleStatusError(s.commitSha ?? "");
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
        commitSha: "c".repeat(40),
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

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["unrecognised", "maybe"],
  ])("asks the host when the fork flag is %s, and posts nothing to a fork", async (_name, flag) => {
    const r = recorder([], { pullRequest: { isFork: true } });
    await reportGateToAzureDevOps(REPORT, r.deps({ ...PR_ENV, SYSTEM_PULLREQUEST_ISFORK: flag }));
    expect(r.statuses).toEqual([]);
    expect(r.created).toEqual([]);
    expect(r.lines.at(-1)).toMatch(/fork/);
  });

  it("posts nothing when the fork flag is unknown and the host cannot say either", async () => {
    const r = recorder([], { pullRequest: new Error("503") });
    await reportGateToAzureDevOps(
      REPORT,
      r.deps({ ...PR_ENV, SYSTEM_PULLREQUEST_ISFORK: undefined }),
    );
    expect(r.statuses).toEqual([]);
    expect(r.created).toEqual([]);
    expect(r.lines.some((l) => l.startsWith("warning") && /fork/.test(l))).toBe(true);
  });

  it("posts when the fork flag is unknown but the host says the pull request is not a fork", async () => {
    const r = recorder([], { pullRequest: { isFork: false } });
    await reportGateToAzureDevOps(
      REPORT,
      r.deps({ ...PR_ENV, SYSTEM_PULLREQUEST_ISFORK: undefined }),
    );
    expect(r.statuses).toHaveLength(1);
    expect(r.created).toHaveLength(1);
  });

  it("posts no verdict for a build whose source commit is unknown", async () => {
    const r = recorder();
    await reportGateToAzureDevOps(
      REPORT,
      r.deps({ ...PR_ENV, SYSTEM_PULLREQUEST_SOURCECOMMITID: undefined }),
    );
    expect(r.statuses).toEqual([]);
    expect(r.created).toEqual([]);
    expect(r.lines.some((l) => l.startsWith("warning"))).toBe(true);
  });

  it("posts no status or thread for a commit the pull request has moved past", async () => {
    const r = recorder([thread(5, { [SUMMARY_PROPERTY]: "4700" })], { staleStatus: true });
    await reportGateToAzureDevOps({ ...REPORT, verdict: "pass" }, r.deps(PR_ENV));
    expect(r.statuses).toEqual([]);
    expect(r.created).toEqual([]);
    expect(r.resolved).toEqual([]);
    expect(r.lines.some((l) => l.startsWith("warning") && /newer|superseded/.test(l))).toBe(true);
  });

  it("posts nothing for a build whose commit is not the pull request's current one, even one the pull request once had", async () => {
    const r = recorder([thread(5, { [SUMMARY_PROPERTY]: "4700" })], {
      pullRequest: { headSha: "d".repeat(40) },
    });
    await reportGateToAzureDevOps(REPORT, r.deps(PR_ENV));
    expect(r.statuses).toEqual([]);
    expect(r.created).toEqual([]);
    expect(r.resolved).toEqual([]);
    expect(r.lines.some((l) => l.startsWith("warning") && /superseded/.test(l))).toBe(true);
  });

  it("compares the commits without regard to case", async () => {
    const r = recorder([], { pullRequest: { headSha: "C".repeat(40) } });
    await reportGateToAzureDevOps(REPORT, r.deps(PR_ENV));
    expect(r.statuses).toHaveLength(1);
    expect(r.created).toHaveLength(1);
  });

  it("posts nothing when the pull request's current commit cannot be read", async () => {
    const r = recorder([], { pullRequest: { headSha: undefined } });
    await reportGateToAzureDevOps(REPORT, r.deps(PR_ENV));
    expect(r.statuses).toEqual([]);
    expect(r.created).toEqual([]);
    expect(r.lines.some((l) => l.startsWith("warning") && /could not be read/.test(l))).toBe(true);
  });

  it("fails the step when the current commit read fails, rather than posting unchecked", async () => {
    const r = recorder([], { pullRequest: new Error("503") });
    await expect(reportGateToAzureDevOps(REPORT, r.deps(PR_ENV))).rejects.toThrow("503");
    expect(r.statuses).toEqual([]);
    expect(r.created).toEqual([]);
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

describe("a slow build for an old push next to the build for the new one", () => {
  const OLD = {
    ...PR_ENV,
    BUILD_BUILDID: "4700",
    SYSTEM_PULLREQUEST_SOURCECOMMITID: "b".repeat(40),
  };
  const NEW = {
    ...PR_ENV,
    BUILD_BUILDID: "4711",
    SYSTEM_PULLREQUEST_SOURCECOMMITID: "c".repeat(40),
  };

  /** One pull request whose head is the new commit; its threads live here, so both builds see each other's. */
  function host() {
    const threads: HostThread[] = [];
    const statuses: NewStatus[] = [];
    let nextId = 900;
    const client = (): GitHostClient =>
      ({
        getPullRequest: async () => ({ headSha: "c".repeat(40), isFork: false }),
        listThreads: async () => threads,
        createThread: async (_n: number, t: NewThread) => {
          threads.push({
            id: nextId,
            state: "open",
            anchor: undefined,
            comments: [],
            properties: t.properties ?? {},
          });
          return nextId++;
        },
        setThreadResolved: async (_n: number, id: number, resolved: boolean) => {
          const found = threads.find((t) => t.id === id);
          if (found !== undefined) Object.assign(found, { state: resolved ? "resolved" : "open" });
        },
        setStatus: async (_n: number, s: NewStatus) => {
          statuses.push(s);
        },
      }) as unknown as GitHostClient;
    const run = (env: Record<string, string | undefined>, report: GateReport) => {
      const log: CiLog = {
        info: () => {},
        warning: () => {},
        error: () => {},
        setSecret: () => {},
        setOutput: () => {},
        uploadSummary: () => {},
      };
      return reportGateToAzureDevOps(report, { env, log, client, writeFile: () => {} });
    };
    return { threads, statuses, run };
  }

  const failing: GateReport = { ...REPORT, verdict: "fail" };
  const passing: GateReport = { ...REPORT, verdict: "pass" };

  it("leaves the new build's pass standing when the old build's failure finishes last", async () => {
    const h = host();
    await h.run(NEW, passing);
    await h.run(OLD, failing);
    expect(h.statuses.map((s) => s.state)).toEqual(["success"]);
    expect(h.threads.map((t) => [t.properties[SUMMARY_PROPERTY], t.state])).toEqual([
      ["4711", "open"],
    ]);
  });

  it("posts no failure from the old build when it finishes first either", async () => {
    const h = host();
    await h.run(OLD, failing);
    await h.run(NEW, passing);
    expect(h.statuses.map((s) => s.state)).toEqual(["success"]);
    expect(h.threads.map((t) => [t.properties[SUMMARY_PROPERTY], t.state])).toEqual([
      ["4711", "open"],
    ]);
  });
});

describe("azureDevOpsProjectVisibility", () => {
  const reading = (isPrivate: boolean | Error) => {
    const calls: AzureDevOpsClientOptions[] = [];
    const client = (o: AzureDevOpsClientOptions) => {
      calls.push(o);
      return {
        getRepository: async () => {
          if (isPrivate instanceof Error) throw isPrivate;
          return { defaultBranch: "main", isPrivate };
        },
      } as unknown as GitHostClient;
    };
    return { calls, client };
  };

  it("reads the project's visibility with SYSTEM_ACCESSTOKEN", async () => {
    const r = reading(false);
    expect(await azureDevOpsProjectVisibility(PR_ENV, r.client)).toBe("public");
    expect(r.calls[0]).toMatchObject({
      project: PR_ENV.SYSTEM_TEAMPROJECTID,
      auth: { type: "bearer", token: "job-token" },
    });
    expect(await azureDevOpsProjectVisibility(PR_ENV, reading(true).client)).toBe("private");
  });

  it("is unknown without the token (the environment states none) and on a failed read", async () => {
    const r = reading(true);
    expect(
      await azureDevOpsProjectVisibility({ ...PR_ENV, SYSTEM_ACCESSTOKEN: undefined }, r.client),
    ).toBeUndefined();
    expect(r.calls).toHaveLength(0);
    expect(
      await azureDevOpsProjectVisibility(PR_ENV, reading(new Error("401")).client),
    ).toBeUndefined();
  });
});
