// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import type { GateReport } from "#app/host/azureDevOps/gateReport";
import type { GitLabClientOptions } from "#app/host/gitlab/client";
import { gitlabProjectVisibility, reportGateToGitLab } from "#app/host/gitlab/gateReport";
import type { CiLog, GitHostClient, HostThread, NewThread } from "#app/host/types";

const MR_ENV: Record<string, string | undefined> = {
  GITLAB_CI: "true",
  CI_SERVER_URL: "https://gitlab.com",
  CI_API_V4_URL: "https://gitlab.com/api/v4",
  CI_PROJECT_ID: "4242",
  CI_PROJECT_PATH: "fabrikam/infra",
  CI_PROJECT_DIR: "/builds/fabrikam/infra",
  CI_PIPELINE_ID: "9001",
  CI_JOB_ID: "31337",
  CI_COMMIT_SHA: "a".repeat(40),
  CI_COMMIT_REF_NAME: "feature",
  CI_PIPELINE_SOURCE: "merge_request_event",
  CI_MERGE_REQUEST_IID: "22",
  CI_MERGE_REQUEST_PROJECT_ID: "4242",
  CI_MERGE_REQUEST_PROJECT_PATH: "fabrikam/infra",
  CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "4242",
  CI_MERGE_REQUEST_SOURCE_PROJECT_PATH: "fabrikam/infra",
  CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "feature",
  CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "main",
  ARKWARDEN_GITLAB_TOKEN: "glpat-secret",
};

const REPORT: GateReport = {
  verdict: "fail",
  posture: "action-required",
  concerns: 3,
  line: "arkwarden: action-required — 3 open concerns",
  markdown: "# Assessment\n\n3 concerns",
};

const PROPERTY = "arkwarden.findingsGate";

function recorder(
  threads: HostThread[] = [],
  failResolve: number[] = [],
  head: string | null = "a".repeat(40),
) {
  const lines: string[] = [];
  const files: Record<string, string> = {};
  const created: NewThread[] = [];
  const resolved: number[] = [];
  const options: GitLabClientOptions[] = [];
  const log: CiLog = {
    info: (m) => lines.push(`info ${m}`),
    warning: (m) => lines.push(`warning ${m}`),
    error: (m) => lines.push(`error ${m}`),
    setSecret: (v) => lines.push(`secret ${v}`),
    setOutput: (n, v) => lines.push(`output ${n}=${v}`),
    uploadSummary: (p) => lines.push(`summary ${p}`),
  };
  const client = (o: GitLabClientOptions): GitHostClient => {
    options.push(o);
    return {
      host: "gitlab",
      capabilities: {} as GitHostClient["capabilities"],
      getRepository: async () => ({ defaultBranch: "main", isPrivate: true }),
      getPullRequest: async () => ({
        number: 22,
        title: "",
        body: "",
        state: "open",
        draft: false,
        author: "",
        baseRef: "main",
        headRef: "feature",
        headSha: head ?? undefined,
        isFork: false,
        labels: [],
      }),
      listChangedFiles: async () => [],
      listThreads: async () => threads,
      createThread: async (_n, t) => {
        created.push(t);
        return 900;
      },
      replyToThread: async () => {},
      setThreadResolved: async (_n, id, r) => {
        if (failResolve.includes(id)) throw new Error("403 Forbidden");
        if (r) resolved.push(id);
      },
      setStatus: async () => {
        throw new Error("a status is not posted");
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
  return { lines, files, created, resolved, options, deps };
}

const thread = (
  id: number,
  properties: Record<string, string>,
  state: "open" | "resolved" = "open",
): HostThread => ({ id, state, anchor: undefined, comments: [], properties });

describe("reportGateToGitLab", () => {
  it("sets outputs, writes the report, posts one summary thread and resolves the old one", async () => {
    const r = recorder([
      thread(5, { [PROPERTY]: "31000" }),
      thread(6, { [PROPERTY]: "30000" }, "resolved"),
      thread(7, {}),
    ]);
    await reportGateToGitLab(REPORT, r.deps(MR_ENV));

    expect(r.lines).toEqual([
      "output findings-gate=fail",
      "output posture=action-required",
      "output concerns=3",
      "summary /builds/fabrikam/infra/arkwarden-findings-gate.md",
      `error ${REPORT.line}`,
      "secret glpat-secret",
    ]);
    expect(r.files["/builds/fabrikam/infra/arkwarden-findings-gate.md"]).toBe(REPORT.markdown);
    expect(r.options).toEqual([
      { apiUrl: "https://gitlab.com/api/v4", projectId: "4242", token: "glpat-secret" },
    ]);
    expect(r.created).toEqual([{ body: REPORT.markdown, properties: { [PROPERTY]: "31337" } }]);
    // a failing gate leaves its own thread open
    expect(r.resolved).toEqual([5]);
  });

  it("resolves the thread of a passing run at once, so open threads never block a passing merge", async () => {
    const r = recorder();
    await reportGateToGitLab({ ...REPORT, verdict: "pass" }, r.deps(MR_ENV));
    expect(r.resolved).toEqual([900]);
    expect(r.lines.some((l) => l.startsWith("error"))).toBe(false);

    const unsure = recorder();
    await reportGateToGitLab({ ...REPORT, verdict: "inconclusive" }, unsure.deps(MR_ENV));
    expect(unsure.resolved).toEqual([]);
    expect(unsure.lines).toContain(`error ${REPORT.line} (inconclusive)`);
  });

  it("posts nothing for a run whose commit the merge request no longer has", async () => {
    const r = recorder([thread(5, { [PROPERTY]: "1" })], [], "b".repeat(40));
    await reportGateToGitLab({ ...REPORT, verdict: "pass" }, r.deps(MR_ENV));
    expect(r.created).toEqual([]);
    expect(r.resolved).toEqual([]);
    expect(r.lines.at(-1)).toMatch(/warning .*newer commit than aaaaaaa.*superseded/);
    expect(r.lines).toContain("output findings-gate=pass");
  });

  it("compares the commits without regard to case", async () => {
    const r = recorder([], [], "A".repeat(40));
    await reportGateToGitLab(REPORT, r.deps(MR_ENV));
    expect(r.created).toHaveLength(1);
  });

  it("posts nothing when the merge request's current commit cannot be read", async () => {
    const r = recorder([], [], null);
    await reportGateToGitLab(REPORT, r.deps(MR_ENV));
    expect(r.created).toEqual([]);
    expect(r.lines.at(-1)).toMatch(/warning .*current commit.*no thread posted/);
  });

  it("posts nothing when the run cannot say which commit it scanned", async () => {
    const r = recorder();
    await reportGateToGitLab(
      REPORT,
      r.deps({ ...MR_ENV, CI_MERGE_REQUEST_EVENT_TYPE: "merged_result" }),
    );
    expect(r.created).toEqual([]);
    expect(r.lines.at(-1)).toMatch(/warning .*CI_MERGE_REQUEST_SOURCE_BRANCH_SHA/);
  });

  it("never resolves the thread of a newer run", async () => {
    const r = recorder([
      thread(5, { [PROPERTY]: "31000" }),
      thread(6, { [PROPERTY]: "31337" }),
      thread(7, { [PROPERTY]: "40000" }),
      thread(8, { [PROPERTY]: "not a job id" }),
    ]);
    await reportGateToGitLab(REPORT, r.deps(MR_ENV));
    expect(r.resolved).toEqual([5]);
  });

  it("names a resolve it was not allowed to make and still posts the summary", async () => {
    const r = recorder([thread(5, { [PROPERTY]: "1" })], [5]);
    await reportGateToGitLab(REPORT, r.deps(MR_ENV));
    expect(r.created).toHaveLength(1);
    expect(r.lines.at(-1)).toMatch(/warning could not resolve thread 5 on merge request !22: 403/);
  });

  it("posts nothing on a pipeline that is not for a merge request", async () => {
    const r = recorder();
    await reportGateToGitLab(
      REPORT,
      r.deps({
        ...MR_ENV,
        CI_PIPELINE_SOURCE: "push",
        CI_MERGE_REQUEST_IID: undefined,
        ARKWARDEN_GITLAB_TOKEN: undefined,
      }),
    );
    expect(r.options).toEqual([]);
    expect(r.lines).toContain("output findings-gate=fail");
    expect(r.lines.at(-1)).toMatch(/not a merge request pipeline/);
  });

  it("posts nothing to a fork's merge request, or one that does not say, and needs no token", async () => {
    for (const source of ["7", undefined]) {
      const r = recorder();
      await reportGateToGitLab(
        REPORT,
        r.deps({
          ...MR_ENV,
          CI_MERGE_REQUEST_SOURCE_PROJECT_ID: source,
          ARKWARDEN_GITLAB_TOKEN: undefined,
        }),
      );
      expect(r.options).toEqual([]);
      expect(r.lines.at(-1)).toMatch(/fork/);
    }
  });

  it("explains that the job token cannot post, and what to set up instead", async () => {
    const r = recorder();
    await expect(
      reportGateToGitLab(
        REPORT,
        r.deps({ ...MR_ENV, ARKWARDEN_GITLAB_TOKEN: undefined, CI_JOB_TOKEN: "jobtoken" }),
      ),
    ).rejects.toThrow(/CI_JOB_TOKEN cannot post merge request notes.*ARKWARDEN_GITLAB_TOKEN/);
    await expect(
      reportGateToGitLab(REPORT, r.deps({ ...MR_ENV, ARKWARDEN_GITLAB_TOKEN: "" })),
    ).rejects.toThrow(/ARKWARDEN_GITLAB_TOKEN is not set: store a service account token/);
    expect(r.created).toEqual([]);
  });

  it("shortens a long report in the thread and keeps the file whole", async () => {
    const r = recorder();
    const long = "x".repeat(150_000);
    await reportGateToGitLab({ ...REPORT, markdown: long }, r.deps(MR_ENV));
    const body = r.created[0]?.body ?? "";
    expect(body.length).toBe(100_000);
    expect(body).toMatch(/arkwarden-findings-gate\.md\.$/);
    expect(r.files["/builds/fabrikam/infra/arkwarden-findings-gate.md"]).toBe(long);
  });
});

describe("gitlabProjectVisibility", () => {
  const reading = (isPrivate: boolean | Error) => {
    const calls: GitLabClientOptions[] = [];
    const client = (o: GitLabClientOptions) => {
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

  it.each([
    ["public", "public"],
    ["private", "private"],
    ["internal", "public"],
  ])(
    "takes CI_PROJECT_VISIBILITY=%s as the job states it, without asking the API (%s)",
    async (value, read) => {
      const r = reading(true);
      expect(
        await gitlabProjectVisibility({ ...MR_ENV, CI_PROJECT_VISIBILITY: value }, r.client),
      ).toBe(read);
      expect(r.calls).toHaveLength(0);
    },
  );

  it("asks the project with the token when the job does not say (isPrivate)", async () => {
    const r = reading(false);
    expect(await gitlabProjectVisibility(MR_ENV, r.client)).toBe("public");
    expect(r.calls[0]).toMatchObject({ projectId: "4242", token: "glpat-secret" });
    expect(await gitlabProjectVisibility(MR_ENV, reading(true).client)).toBe("private");
  });

  it("is unknown without a token, on a failed read, and outside GitLab CI", async () => {
    const r = reading(true);
    expect(
      await gitlabProjectVisibility({ ...MR_ENV, ARKWARDEN_GITLAB_TOKEN: undefined }, r.client),
    ).toBeUndefined();
    expect(r.calls).toHaveLength(0);
    expect(await gitlabProjectVisibility(MR_ENV, reading(new Error("403")).client)).toBeUndefined();
    expect(await gitlabProjectVisibility({}, r.client)).toBeUndefined();
  });
});
