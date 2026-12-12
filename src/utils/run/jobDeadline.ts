import { readFileSync } from "node:fs";
import { errorMessage } from "@arkwarden/core/errors";
import { parse as parseYaml } from "yaml";
import { log } from "#app/utils/cli";

/**
 * The job's own wall clock.
 *
 * The run timer (the `timeout` input, one hour by default) bounds how long the AGENT may
 * take. GitHub bounds how long the JOB may take (`timeout-minutes`, 360 when unset), and
 * it enforces that by cancelling the job: a job set to 20 minutes under a one-hour run
 * timer is killed with nothing posted. This module finds the job's deadline so the run can
 * end itself, with time left to say why, before GitHub does.
 *
 * Everything here fails OPEN: any piece that cannot be found leaves the run on its own
 * timer, as before, and says so in the log.
 */

/** GitHub's default when a job sets no `timeout-minutes`. */
export const DEFAULT_JOB_TIMEOUT_MINUTES = 360;

/**
 * Held back from the end of the job, for what happens after the run stops: the error
 * body, the PR comment, the job summary, the run artifacts. This is the finalisation
 * budget: the run stops starting agent work (no resume, no grace turn) at the deadline
 * less this, and the steps after it spend it in order of importance (see
 * `optionalStepFits`).
 */
export const JOB_DEADLINE_RESERVE_MS = 2 * 60_000;

/**
 * An optional finalisation step (the learnings file, the Cloud report, the signed evidence)
 * starts only with this much of the job left. Each makes calls of up to 30 s, so a step
 * begun with less would be cut off by GitHub mid-call, and what it displaced (the error
 * body, the PR comment, the job summary) is what the user needs.
 */
export const OPTIONAL_STEP_MIN_LEFT_MS = 45_000;

/** However close the deadline is, the run gets this long to start: stopping at once says nothing useful. */
export const JOB_DEADLINE_MIN_RUN_MS = 30_000;

/** What a run stopped by the job's deadline says first. The error renderer recognises it. */
export const JOB_DEADLINE_ERROR_PREFIX = "run stopped ahead of the job's timeout-minutes";

export type JobDeadlineEnv = {
  GITHUB_ACTIONS?: string | undefined;
  GITHUB_REPOSITORY?: string | undefined;
  GITHUB_RUN_ID?: string | undefined;
  GITHUB_RUN_ATTEMPT?: string | undefined;
  GITHUB_ACTION?: string | undefined;
  GITHUB_ACTION_REPOSITORY?: string | undefined;
  GITHUB_JOB?: string | undefined;
  GITHUB_WORKFLOW_REF?: string | undefined;
  GITHUB_WORKFLOW_SHA?: string | undefined;
  RUNNER_NAME?: string | undefined;
};

/** The two REST calls this needs, so a test hands over a fake instead of a client. */
export type JobDeadlineClient = {
  rest: {
    actions: {
      listJobsForWorkflowRunAttempt(args: {
        owner: string;
        repo: string;
        run_id: number;
        attempt_number: number;
        per_page: number;
      }): Promise<{
        data: {
          jobs: Array<{
            status: string;
            runner_name: string | null;
            started_at: string | null;
          }>;
        };
      }>;
    };
    repos: {
      getContent(args: {
        owner: string;
        repo: string;
        path: string;
        ref: string;
      }): Promise<{ data: unknown }>;
    };
  };
};

export type JobDeadlineSource = "runner-process" | "jobs-api" | "this-step";

export type JobDeadline = {
  /** When the run must stop so it can still report: job start + `timeout-minutes` - the reserve. */
  atMs: number;
  timeoutMinutes: number;
  /** When the job started, and what said so. */
  startedAtMs: number;
  startedFrom: JobDeadlineSource;
};

export type JobDeadlineDeps = {
  env: JobDeadlineEnv;
  octokit: JobDeadlineClient;
  now?: () => number;
  /** When the runner process of this job started; `undefined` where it cannot be told. */
  runnerStartMs?: () => number | undefined;
  /** When this step began; the process start by default. */
  stepStartMs?: () => number;
};

/** Why one source could not answer: logged, never thrown. */
type Unknown = { reason: string };

function isUnknown(value: unknown): value is Unknown {
  return typeof value === "object" && value !== null && "reason" in value;
}

/**
 * `timeout-minutes` of the named job in a workflow file. 360 when the job sets none; a
 * value that is an expression (`${{ inputs.minutes }}`) cannot be evaluated here and is
 * reported as unknown rather than guessed.
 */
export function jobTimeoutMinutes(workflowYaml: string, jobId: string): number | Unknown {
  let doc: unknown;
  try {
    doc = parseYaml(workflowYaml);
  } catch (err) {
    return { reason: `the workflow file does not parse (${errorMessage(err)})` };
  }
  const jobs = (doc as { jobs?: unknown } | null)?.jobs;
  const job =
    typeof jobs === "object" && jobs !== null
      ? (jobs as Record<string, unknown>)[jobId]
      : undefined;
  if (typeof job !== "object" || job === null) {
    return { reason: `job "${jobId}" is not in the workflow file (a reusable workflow?)` };
  }
  // a job that calls a reusable workflow has no steps and no timeout of its own: when the
  // called workflow's job shares its id, this entry is the caller's, not the running job's
  if ("uses" in job) {
    return { reason: `job "${jobId}" calls a reusable workflow, so its own limits are not here` };
  }
  const value = (job as Record<string, unknown>)["timeout-minutes"];
  if (value === undefined || value === null) return DEFAULT_JOB_TIMEOUT_MINUTES;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  return { reason: `timeout-minutes is ${JSON.stringify(value)}, not a number` };
}

/**
 * `timeout-minutes` of the step with this id in the named job, or `undefined` when the step
 * sets none or cannot be found. GitHub cancels a step at its own limit, which the job's
 * `timeout-minutes` knows nothing about. A step limit that is an expression is not guessed.
 *
 * A step with no `id:` gets a generated one (`__self`, `__owner_repo`) that is not in the
 * file. Then the shortest limit among the id-less steps that run this action counts:
 * `uses: <actionRepository>@…` (or `./…` for a local action, where the runner leaves
 * `actionRepository` empty). Picking the shortest can only end the run early, never late.
 */
export function stepTimeoutMinutes(
  workflowYaml: string,
  jobId: string,
  stepId: string,
  actionRepository?: string,
): number | undefined {
  let doc: unknown;
  try {
    doc = parseYaml(workflowYaml);
  } catch {
    return undefined;
  }
  const jobs = (doc as { jobs?: Record<string, { steps?: unknown }> } | null)?.jobs;
  const steps = jobs?.[jobId]?.steps;
  if (!Array.isArray(steps)) return undefined;
  const records = steps.filter(
    (candidate): candidate is Record<string, unknown> =>
      typeof candidate === "object" && candidate !== null,
  );
  const minutesOf = (step: Record<string, unknown> | undefined): number | undefined => {
    const value = step?.["timeout-minutes"];
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
  };
  const step = records.find((candidate) => candidate.id === stepId);
  if (step || !stepId.startsWith("__")) return minutesOf(step);
  const runsThisAction = (uses: unknown): boolean =>
    typeof uses === "string" &&
    (actionRepository
      ? uses.toLowerCase().startsWith(`${actionRepository.toLowerCase()}@`)
      : uses.startsWith("./"));
  const limits = records
    .filter((candidate) => candidate.id === undefined && runsThisAction(candidate.uses))
    .flatMap((candidate) => minutesOf(candidate) ?? []);
  return limits.length > 0 ? Math.min(...limits) : undefined;
}

/** `owner/repo/.github/workflows/x.yml@refs/heads/main` -> `.github/workflows/x.yml` when it is in `repository`. */
function workflowPath(ref: string, repository: string): string | Unknown {
  if (!ref.startsWith(`${repository}/`)) {
    return { reason: `the workflow is not in ${repository} (a reusable workflow?)` };
  }
  const at = ref.indexOf("@");
  const path = ref.slice(repository.length + 1, at === -1 ? undefined : at);
  return path || { reason: "GITHUB_WORKFLOW_REF names no file" };
}

async function readWorkflowTimeout(
  deps: JobDeadlineDeps,
  owner: string,
  repo: string,
): Promise<{ jobMinutes: number; stepMinutes: number | undefined } | Unknown> {
  const { GITHUB_JOB: jobId, GITHUB_WORKFLOW_REF: ref, GITHUB_WORKFLOW_SHA: sha } = deps.env;
  if (!jobId || !ref || !sha)
    return { reason: "the runner did not say which workflow job this is" };
  const path = workflowPath(ref, `${owner}/${repo}`);
  if (isUnknown(path)) return path;
  let data: unknown;
  try {
    data = (await deps.octokit.rest.repos.getContent({ owner, repo, path, ref: sha })).data;
  } catch (err) {
    return { reason: `${path} could not be read at ${sha.slice(0, 7)} (${errorMessage(err)})` };
  }
  const file = data as { type?: unknown; content?: unknown; encoding?: unknown } | null;
  if (file?.type !== "file" || typeof file.content !== "string" || file.encoding !== "base64") {
    return { reason: `${path} came back without its content` };
  }
  const yaml = Buffer.from(file.content, "base64").toString("utf8");
  const jobMinutes = jobTimeoutMinutes(yaml, jobId);
  if (isUnknown(jobMinutes)) return jobMinutes;
  const stepId = deps.env.GITHUB_ACTION;
  return {
    jobMinutes,
    stepMinutes: stepId
      ? stepTimeoutMinutes(yaml, jobId, stepId, deps.env.GITHUB_ACTION_REPOSITORY)
      : undefined,
  };
}

/**
 * When the job started, from the jobs API: the one in-progress job on this runner. Needs
 * `actions: read`, which a typical review workflow does not grant, so it is the second choice.
 */
async function jobStartFromApi(
  deps: JobDeadlineDeps,
  owner: string,
  repo: string,
): Promise<number | Unknown> {
  const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt, RUNNER_NAME: runner } = deps.env;
  if (!runId || !runner) return { reason: "no run id or runner name" };
  try {
    const { data } = await deps.octokit.rest.actions.listJobsForWorkflowRunAttempt({
      owner,
      repo,
      run_id: Number(runId),
      attempt_number: Number(attempt) > 0 ? Number(attempt) : 1,
      per_page: 100,
    });
    const mine = data.jobs.filter((j) => j.status === "in_progress" && j.runner_name === runner);
    const startedAt = mine.length === 1 ? Date.parse(mine[0]?.started_at ?? "") : Number.NaN;
    return Number.isFinite(startedAt)
      ? startedAt
      : { reason: `${mine.length} in-progress job(s) on runner ${runner}` };
  } catch (err) {
    return { reason: errorMessage(err) };
  }
}

/**
 * The deadline the job puts on this run, or `undefined` (fail open) when it cannot be worked
 * out. The start of the job is, in order: the runner process (no permission needed, Linux),
 * the jobs API, and the start of this step. The last undercounts the time the earlier steps
 * took, so the deadline it gives can be late; the log says when that is the source.
 */
export async function resolveJobDeadline(deps: JobDeadlineDeps): Promise<JobDeadline | undefined> {
  const { env } = deps;
  if (env.GITHUB_ACTIONS !== "true") return undefined;
  const now = deps.now ?? Date.now;
  const [owner, repo] = (env.GITHUB_REPOSITORY ?? "").split("/");
  if (!owner || !repo) return undefined;

  const failOpen = (why: string): undefined => {
    log.info(`» job timeout-minutes not detected (${why}); only the run timer applies`);
    return undefined;
  };

  const limits = await readWorkflowTimeout(deps, owner, repo);
  if (isUnknown(limits)) return failOpen(limits.reason);
  const { jobMinutes, stepMinutes } = limits;

  let startedAtMs = (deps.runnerStartMs ?? runnerProcessStartMs)();
  let startedFrom: JobDeadlineSource = "runner-process";
  const stepStart = deps.stepStartMs ?? (() => now() - process.uptime() * 1000);
  if (startedAtMs === undefined) {
    const fromApi = await jobStartFromApi(deps, owner, repo);
    if (isUnknown(fromApi)) {
      log.debug(`» job start not read from the jobs API: ${fromApi.reason}`);
      startedAtMs = stepStart();
      startedFrom = "this-step";
    } else {
      startedAtMs = fromApi;
      startedFrom = "jobs-api";
    }
  }
  // a clock that disagrees with the job's by more than the job's whole timeout is not evidence
  if (startedAtMs > now() || now() - startedAtMs > jobMinutes * 60_000) {
    return failOpen("the job start is not consistent with the clock");
  }

  // the step's own timeout-minutes counts from the step's start; whichever limit comes first binds
  const jobEndMs = startedAtMs + jobMinutes * 60_000;
  const stepEndMs = stepMinutes === undefined ? Infinity : stepStart() + stepMinutes * 60_000;
  const stepBinds = stepEndMs < jobEndMs;
  return {
    atMs: Math.min(jobEndMs, stepEndMs) - JOB_DEADLINE_RESERVE_MS,
    timeoutMinutes: stepBinds ? (stepMinutes ?? jobMinutes) : jobMinutes,
    startedAtMs,
    startedFrom,
  };
}

/** When GitHub cancels the job: the deadline the run stops at, plus the reserve held back from it. */
export function jobEndsAtMs(deadline: JobDeadline): number {
  return deadline.atMs + JOB_DEADLINE_RESERVE_MS;
}

/**
 * Whether an optional finalisation step may start. `endsAtMs` is `jobEndsAtMs`, or `undefined`
 * when the job's limit was not found: nothing is held back then, as before.
 */
export function optionalStepFits(endsAtMs: number | undefined, now: number): boolean {
  return endsAtMs === undefined || endsAtMs - now >= OPTIONAL_STEP_MIN_LEFT_MS;
}

/** How long the run may go on, in ms: until the deadline, but never less than the minimum. */
export function remainingUntil(deadline: JobDeadline, now: number): number {
  return Math.max(deadline.atMs - now, JOB_DEADLINE_MIN_RUN_MS);
}

const CLOCK_TICKS_PER_SECOND = 100;
const MAX_ANCESTORS = 12;

/**
 * When the runner's worker process for this job started: it is spawned for the job, so it
 * marks the job's start to within seconds. Walks this process's parents through `/proc`
 * (Linux; a job in a container sees no worker, and macOS and Windows have no `/proc`).
 */
export function runnerProcessStartMs(
  read: (path: string) => string = (p) => readFileSync(p, "utf8"),
  startPid: number = process.pid,
): number | undefined {
  try {
    const btime = /^btime\s+(\d+)$/m.exec(read("/proc/stat"))?.[1];
    if (!btime) return undefined;
    let pid = startPid;
    for (let depth = 0; depth < MAX_ANCESTORS && pid > 1; depth++) {
      const stat = read(`/proc/${pid}/stat`);
      const open = stat.indexOf("(");
      const close = stat.lastIndexOf(")");
      // fields after the command name: state, ppid, ... starttime is the 22nd overall
      const fields = stat.slice(close + 2).split(" ");
      if (stat.slice(open + 1, close).startsWith("Runner.Worker")) {
        const ticks = Number(fields[19]);
        return Number.isFinite(ticks)
          ? Number(btime) * 1000 + (ticks / CLOCK_TICKS_PER_SECOND) * 1000
          : undefined;
      }
      pid = Number(fields[1]);
    }
  } catch {
    // no /proc, or a process went away while it was read
  }
  return undefined;
}
