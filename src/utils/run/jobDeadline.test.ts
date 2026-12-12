import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_JOB_TIMEOUT_MINUTES,
  JOB_DEADLINE_MIN_RUN_MS,
  JOB_DEADLINE_RESERVE_MS,
  type JobDeadlineClient,
  type JobDeadlineEnv,
  jobEndsAtMs,
  jobTimeoutMinutes,
  OPTIONAL_STEP_MIN_LEFT_MS,
  optionalStepFits,
  remainingUntil,
  resolveJobDeadline,
  runnerProcessStartMs,
  stepTimeoutMinutes,
} from "#app/utils/run/jobDeadline";

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

import { log } from "#app/utils/cli";

const HERE = dirname(fileURLToPath(import.meta.url));
const workflow = (name: string) =>
  readFileSync(join(HERE, "__fixtures__", "workflows", name), "utf8");

const MINUTE = 60_000;
const NOW = Date.parse("2026-12-08T12:00:00Z");
const SHA = "0123456789abcdef0123456789abcdef01234567";

const ENV: JobDeadlineEnv = {
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: "acme/infra",
  GITHUB_RUN_ID: "991",
  GITHUB_RUN_ATTEMPT: "2",
  GITHUB_JOB: "review",
  GITHUB_WORKFLOW_REF: "acme/infra/.github/workflows/review.yml@refs/pull/7/merge",
  GITHUB_WORKFLOW_SHA: SHA,
  RUNNER_NAME: "GitHub Actions 1000001",
};

type FakeClient = JobDeadlineClient & {
  getContent: ReturnType<typeof vi.fn>;
  listJobs: ReturnType<typeof vi.fn>;
};

function client(opts: {
  file?: string | Error;
  jobs?: Array<{ status: string; runner_name: string | null; started_at: string | null }> | Error;
}): FakeClient {
  const getContent = vi.fn(async () => {
    if (opts.file instanceof Error) throw opts.file;
    return {
      data: {
        type: "file",
        encoding: "base64",
        content: Buffer.from(opts.file ?? workflow("timeout-20.yml")).toString("base64"),
      },
    };
  });
  const listJobs = vi.fn(async () => {
    if (opts.jobs instanceof Error) throw opts.jobs;
    return { data: { jobs: opts.jobs ?? [] } };
  });
  return {
    rest: { actions: { listJobsForWorkflowRunAttempt: listJobs }, repos: { getContent } },
    getContent,
    listJobs,
  };
}

beforeEach(() => vi.clearAllMocks());

describe("jobTimeoutMinutes", () => {
  it("reads the named job's timeout-minutes, not another job's", () => {
    expect(jobTimeoutMinutes(workflow("timeout-20.yml"), "review")).toBe(20);
    expect(jobTimeoutMinutes(workflow("timeout-20.yml"), "lint")).toBe(DEFAULT_JOB_TIMEOUT_MINUTES);
  });

  it("is GitHub's 360 when the job sets none", () => {
    expect(jobTimeoutMinutes(workflow("no-timeout.yml"), "review")).toBe(360);
  });

  it("cannot evaluate an expression and says so", () => {
    expect(jobTimeoutMinutes(workflow("expression-timeout.yml"), "review")).toEqual({
      reason: expect.stringContaining("not a number"),
    });
  });

  it("names a job the file does not hold (a reusable workflow's job)", () => {
    expect(jobTimeoutMinutes(workflow("reusable-caller.yml"), "review")).toEqual({
      reason: expect.stringContaining('job "review" is not in the workflow file'),
    });
  });

  it("reports a file that does not parse", () => {
    expect(jobTimeoutMinutes(workflow("not-yaml.yml"), "review")).toEqual({
      reason: expect.stringContaining("does not parse"),
    });
  });
});

describe("a step's own timeout-minutes", () => {
  const yaml = (extra: string) =>
    `jobs:\n  review:\n    timeout-minutes: 60\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - id: refactor\n        uses: ./\n${extra}`;

  it("reads the limit of the step with the given id", () => {
    expect(stepTimeoutMinutes(yaml("        timeout-minutes: 15\n"), "review", "refactor")).toBe(
      15,
    );
  });

  it("is undefined for a step that sets none, is not found, or uses an expression", () => {
    expect(stepTimeoutMinutes(yaml(""), "review", "refactor")).toBeUndefined();
    expect(
      stepTimeoutMinutes(yaml("        timeout-minutes: 15\n"), "review", "other"),
    ).toBeUndefined();
    expect(
      stepTimeoutMinutes(
        yaml("        timeout-minutes: $" + "{{ inputs.m }}\n"),
        "review",
        "refactor",
      ),
    ).toBeUndefined();
  });

  it("finds an id-less step by the action it runs, taking the shortest limit", () => {
    const idless = (uses: string) =>
      `jobs:\n  review:\n    steps:\n      - uses: actions/checkout@v4\n        timeout-minutes: 1\n      - uses: ${uses}\n        timeout-minutes: 20\n      - uses: ${uses}\n        timeout-minutes: 12\n      - id: named\n        uses: ${uses}\n        timeout-minutes: 2\n`;
    expect(
      stepTimeoutMinutes(
        idless("Arkwarden-io/arkwarden-refactor@v0.1"),
        "review",
        "__arkwarden-io_arkwarden-refactor",
        "arkwarden-io/arkwarden-refactor",
      ),
    ).toBe(12);
    // a local action: the runner leaves GITHUB_ACTION_REPOSITORY empty
    expect(stepTimeoutMinutes(idless("./"), "review", "__self", "")).toBe(12);
    // a generated id with no step that runs this action stays unknown
    expect(
      stepTimeoutMinutes(idless("./"), "review", "__self", "arkwarden-io/arkwarden-refactor"),
    ).toBeUndefined();
    // an explicit id that is not in the file is not guessed
    expect(
      stepTimeoutMinutes(idless("./"), "review", "refactor", "arkwarden-io/arkwarden-refactor"),
    ).toBeUndefined();
  });

  it("ends the run at the step's limit, counted from the step's start, when that comes first", async () => {
    const stepStart = NOW - 2 * MINUTE;
    const deadline = await resolveJobDeadline({
      env: { ...ENV, GITHUB_ACTION: "refactor" },
      octokit: client({ file: yaml("        timeout-minutes: 15\n") }),
      now: () => NOW,
      runnerStartMs: () => NOW - 10 * MINUTE,
      stepStartMs: () => stepStart,
    });
    expect(deadline).toMatchObject({
      atMs: stepStart + 15 * MINUTE - JOB_DEADLINE_RESERVE_MS,
      timeoutMinutes: 15,
    });
  });

  it("keeps the job's limit when it is the shorter one", async () => {
    const started = NOW - 10 * MINUTE;
    const deadline = await resolveJobDeadline({
      env: { ...ENV, GITHUB_ACTION: "refactor" },
      octokit: client({ file: yaml("        timeout-minutes: 500\n") }),
      now: () => NOW,
      runnerStartMs: () => started,
      stepStartMs: () => NOW - 2 * MINUTE,
    });
    expect(deadline).toMatchObject({
      atMs: started + 60 * MINUTE - JOB_DEADLINE_RESERVE_MS,
      timeoutMinutes: 60,
    });
  });

  it("does not take a caller job's entry for the running job (a reusable workflow)", () => {
    expect(
      jobTimeoutMinutes(
        "jobs:\n  review:\n    uses: org/repo/.github/workflows/x.yml@v1\n",
        "review",
      ),
    ).toEqual({ reason: expect.stringContaining("reusable workflow") });
  });
});

describe("resolveJobDeadline", () => {
  it("is the job start plus timeout-minutes, less the reporting reserve", async () => {
    const started = NOW - 3 * MINUTE;
    const c = client({});
    const deadline = await resolveJobDeadline({
      env: ENV,
      octokit: c,
      now: () => NOW,
      runnerStartMs: () => started,
    });
    expect(deadline).toEqual({
      atMs: started + 20 * MINUTE - JOB_DEADLINE_RESERVE_MS,
      timeoutMinutes: 20,
      startedAtMs: started,
      startedFrom: "runner-process",
    });
    // the workflow is read from the commit the run used, in the run's own repository
    expect(c.getContent).toHaveBeenCalledWith({
      owner: "acme",
      repo: "infra",
      path: ".github/workflows/review.yml",
      ref: SHA,
    });
    // the runner process answered, so the permission-hungry jobs API was not asked
    expect(c.listJobs).not.toHaveBeenCalled();
  });

  it("falls back to the jobs API: the one in-progress job on this runner", async () => {
    const c = client({
      jobs: [
        {
          status: "completed",
          runner_name: ENV.RUNNER_NAME ?? null,
          started_at: "2026-12-08T10:00:00Z",
        },
        { status: "in_progress", runner_name: "someone else", started_at: "2026-12-08T11:00:00Z" },
        {
          status: "in_progress",
          runner_name: ENV.RUNNER_NAME ?? null,
          started_at: "2026-12-08T11:50:00Z",
        },
      ],
    });
    const deadline = await resolveJobDeadline({
      env: ENV,
      octokit: c,
      now: () => NOW,
      runnerStartMs: () => undefined,
    });
    expect(deadline?.startedFrom).toBe("jobs-api");
    expect(deadline?.startedAtMs).toBe(Date.parse("2026-12-08T11:50:00Z"));
    expect(c.listJobs).toHaveBeenCalledWith({
      owner: "acme",
      repo: "infra",
      run_id: 991,
      attempt_number: 2,
      per_page: 100,
    });
  });

  it("counts from the start of this step when neither source can say, and logs it lower", async () => {
    const c = client({ jobs: new Error("Resource not accessible by integration") });
    const deadline = await resolveJobDeadline({
      env: ENV,
      octokit: c,
      now: () => NOW,
      runnerStartMs: () => undefined,
      stepStartMs: () => NOW - 2 * MINUTE,
    });
    expect(deadline?.startedFrom).toBe("this-step");
    expect(deadline?.atMs).toBe(NOW - 2 * MINUTE + 20 * MINUTE - JOB_DEADLINE_RESERVE_MS);
    expect(log.debug).toHaveBeenCalledWith(expect.stringContaining("Resource not accessible"));
  });

  it("does nothing outside GitHub Actions", async () => {
    const c = client({});
    expect(
      await resolveJobDeadline({ env: { ...ENV, GITHUB_ACTIONS: undefined }, octokit: c }),
    ).toBeUndefined();
    expect(c.getContent).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
  });

  it.each([
    ["the workflow file cannot be read", { file: new Error("Not Found") }, "Not Found"],
    [
      "timeout-minutes is an expression",
      { file: workflow("expression-timeout.yml") },
      "not a number",
    ],
    ["the job is in a reusable workflow", { file: workflow("reusable-caller.yml") }, "reusable"],
  ])("fails open, and says why, when %s", async (_name, opts, why) => {
    const deadline = await resolveJobDeadline({
      env: ENV,
      octokit: client(opts),
      now: () => NOW,
      runnerStartMs: () => NOW - MINUTE,
    });
    expect(deadline).toBeUndefined();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining(why));
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("only the run timer applies"));
  });

  it("fails open when the workflow is in another repository (a caller of a reusable one)", async () => {
    const deadline = await resolveJobDeadline({
      env: {
        ...ENV,
        GITHUB_WORKFLOW_REF: "other/repo/.github/workflows/review.yml@refs/heads/main",
      },
      octokit: client({}),
      now: () => NOW,
      runnerStartMs: () => NOW - MINUTE,
    });
    expect(deadline).toBeUndefined();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("not in acme/infra"));
  });

  it("fails open when the runner did not say which job this is", async () => {
    const deadline = await resolveJobDeadline({
      env: { ...ENV, GITHUB_JOB: undefined },
      octokit: client({}),
      now: () => NOW,
      runnerStartMs: () => NOW - MINUTE,
    });
    expect(deadline).toBeUndefined();
  });

  it("does not trust a job start that the clock contradicts", async () => {
    const deadline = await resolveJobDeadline({
      env: ENV,
      octokit: client({}),
      now: () => NOW,
      runnerStartMs: () => NOW - 21 * MINUTE,
    });
    expect(deadline).toBeUndefined();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("not consistent with the clock"));
  });
});

describe("remainingUntil", () => {
  it("is the time left, and never less than the minimum a run needs to start", () => {
    const deadline = {
      atMs: NOW + 10 * MINUTE,
      timeoutMinutes: 20,
      startedAtMs: NOW,
      startedFrom: "jobs-api",
    } as const;
    expect(remainingUntil(deadline, NOW)).toBe(10 * MINUTE);
    expect(remainingUntil(deadline, NOW + 9.9 * MINUTE + 5_000)).toBe(JOB_DEADLINE_MIN_RUN_MS);
    expect(remainingUntil(deadline, NOW + 30 * MINUTE)).toBe(JOB_DEADLINE_MIN_RUN_MS);
  });
});

describe("runnerProcessStartMs", () => {
  const BTIME = 1_796_000_000;

  /** one `/proc/<pid>/stat` line: pid (comm) state ppid ... starttime is the 22nd field */
  function stat(pid: number, comm: string, ppid: number, startTicks: number): string {
    const middle = Array.from({ length: 16 }, () => "0").join(" "); // fields 5..20
    return `${pid} (${comm}) S ${ppid} ${middle} 1 ${startTicks} 0 0`;
  }

  function proc(files: Record<string, string>): (path: string) => string {
    return (path) => {
      const found = files[path];
      if (found === undefined) throw new Error(`ENOENT ${path}`);
      return found;
    };
  }

  it("is the start of the runner worker above this process, from the boot time and its tick count", () => {
    const read = proc({
      "/proc/stat": `cpu 1 2 3\nbtime ${BTIME}\nprocesses 9\n`,
      "/proc/500/stat": stat(500, "node", 400, 90_000),
      "/proc/400/stat": stat(400, "sh", 300, 80_000),
      "/proc/300/stat": stat(300, "Runner.Worker", 200, 12_345),
      "/proc/200/stat": stat(200, "Runner.Listener", 1, 100),
    });
    expect(runnerProcessStartMs(read, 500)).toBe(BTIME * 1000 + 123_450);
  });

  it("reads a command name that holds spaces and parentheses", () => {
    const read = proc({
      "/proc/stat": `btime ${BTIME}\n`,
      "/proc/500/stat": stat(500, "my (odd) cmd", 300, 1),
      "/proc/300/stat": stat(300, "Runner.Worker", 1, 1_000),
    });
    expect(runnerProcessStartMs(read, 500)).toBe(BTIME * 1000 + 10_000);
  });

  it("is undefined when no ancestor is the worker (a job in a container)", () => {
    const read = proc({
      "/proc/stat": `btime ${BTIME}\n`,
      "/proc/500/stat": stat(500, "node", 7, 1),
      "/proc/7/stat": stat(7, "tini", 1, 1),
    });
    expect(runnerProcessStartMs(read, 500)).toBeUndefined();
  });

  it("is undefined where there is no /proc", () => {
    expect(
      runnerProcessStartMs(() => {
        throw new Error("ENOENT");
      }),
    ).toBeUndefined();
  });
});

describe("the finalisation budget", () => {
  const deadline = {
    atMs: NOW + 10 * MINUTE,
    timeoutMinutes: 20,
    startedAtMs: NOW,
    startedFrom: "jobs-api",
  } as const;

  it("ends where the job's own limit does: the reserve past the deadline the run stops at", () => {
    expect(jobEndsAtMs(deadline)).toBe(NOW + 10 * MINUTE + JOB_DEADLINE_RESERVE_MS);
  });

  it("lets an optional step start only while the minimum it needs is left", () => {
    const endsAt = jobEndsAtMs(deadline);
    expect(optionalStepFits(endsAt, endsAt - OPTIONAL_STEP_MIN_LEFT_MS)).toBe(true);
    expect(optionalStepFits(endsAt, endsAt - OPTIONAL_STEP_MIN_LEFT_MS + 1)).toBe(false);
    expect(optionalStepFits(endsAt, endsAt + MINUTE)).toBe(false);
  });

  it("never holds a step back when the job's end is not known", () => {
    expect(optionalStepFits(undefined, NOW + 100 * MINUTE)).toBe(true);
  });

  it("keeps the minimum well inside the reserve, so the steps that matter come first", () => {
    expect(OPTIONAL_STEP_MIN_LEFT_MS).toBeLessThan(JOB_DEADLINE_RESERVE_MS);
  });
});
