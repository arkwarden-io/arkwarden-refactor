import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { writeToolOutputFile } from "@arkwarden/sandbox/seal";
import { type } from "arktype";
import type { GitHubToolContext } from "#app/mcp/capabilityContext";
import { noteReadFrom } from "#app/mcp/outsiderText";
import { execute, tool } from "#app/mcp/shared";
import { fenceUntrusted } from "#app/mcp/untrustedContent";
import { mapWithConcurrency, mapWithConcurrencySettled } from "#app/utils/concurrency";
import { getTempDir } from "#app/utils/env";
import { log } from "#app/utils/log";

const GetCheckSuiteLogs = type({
  check_suite_id: type.number.describe("the id from check_suite.id"),
});

type LogLine = {
  line: number;
  content: string;
  type: "error" | "warning" | "failure" | "trace";
};

type LogAnalysis = {
  totalLines: number;
  index: LogLine[];
  excerpt: {
    content: string;
    startLine: number;
    endLine: number;
  };
};

export function analyzeLog(logs: string, excerptLines = 80): LogAnalysis {
  const clean = stripVTControlCharacters(logs);
  const lines = clean.split("\n");
  const totalLines = lines.length;

  const index: LogLine[] = [];

  const patterns: Array<{ type: LogLine["type"]; pattern: RegExp; skip?: RegExp }> = [
    { type: "error", pattern: /##\[error\]/i },
    { type: "error", pattern: /\bError:/i },
    { type: "error", pattern: /\bERR_/i },
    { type: "error", pattern: /exit code [1-9]/i },
    { type: "warning", pattern: /##\[warning\]/i },
    { type: "warning", pattern: /\bWARN\b/i, skip: /apt|dpkg|Reading package/i },
    { type: "failure", pattern: /\d+ failed/i },
    { type: "failure", pattern: /FAIL\b/i },
    { type: "failure", pattern: /✕|✗|×/ },
    { type: "trace", pattern: /^\s+at\s+/i },
  ];

  for (const [i, line] of lines.entries()) {
    for (const p of patterns) {
      if (p.pattern.test(line)) {
        if (p.skip?.test(line)) continue;

        // dedupe consecutive traces
        if (p.type === "trace" && index.length > 0 && index[index.length - 1]!.type === "trace") {
          continue;
        }

        // truncate long lines
        const truncated = line.length > 120 ? `${line.slice(0, 117)}...` : line;

        index.push({
          line: i + 1,
          content: truncated.trim(),
          type: p.type,
        });
        break;
      }
    }
  }

  // find excerpt range: focus on LAST ##[error] line
  let errorLine = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/##\[error\]/i.test(lines[i]!)) {
      errorLine = i;
      break;
    }
  }

  let start: number;
  let end: number;

  if (errorLine === -1) {
    start = Math.max(0, totalLines - excerptLines);
    end = totalLines;
  } else {
    const contextAfter = 5;
    const contextBefore = excerptLines - contextAfter;
    start = Math.max(0, errorLine - contextBefore);
    end = Math.min(totalLines, errorLine + contextAfter);
  }

  return {
    totalLines,
    index,
    excerpt: {
      content: lines.slice(start, end).join("\n"),
      startLine: start + 1,
      endLine: end,
    },
  };
}

/** Failed runs whose job lists are fetched at once. Small — a check suite rarely
 *  has more than a handful of failed runs, and each is one paginated call. */
const RUN_LIST_CONCURRENCY = 4;

/** Job logs downloaded at once. Each response is a whole log buffered in memory
 *  before it is written out, so this bounds peak memory as much as it bounds the
 *  request rate. */
const LOG_FETCH_CONCURRENCY = 4;

/** The most of one job log that is kept: written to disk and analysed. A CI log is whatever the
 *  workflow printed, so it has no natural bound; the tail is kept because a failed job ends with
 *  its failure. */
const MAX_JOB_LOG_CHARS = 8 * 1024 * 1024;

/** `text` as is when it fits, else its last `MAX_JOB_LOG_CHARS` (from a line start) behind a marker line. */
function capJobLog(text: string): string {
  if (text.length <= MAX_JOB_LOG_CHARS) return text;
  const tail = text.slice(text.length - MAX_JOB_LOG_CHARS);
  const firstLine = tail.indexOf("\n");
  const kept = firstLine === -1 ? tail : tail.slice(firstLine + 1);
  return `[log truncated: the first ${text.length - kept.length} of ${text.length} characters were dropped, the tail is kept; line numbers below count from this line]\n${kept}`;
}

type JobLogResult = {
  job_id: number;
  job_name: string;
  job_url: string;
  failed_steps: string[];
  log_index: LogLine[];
  excerpt: {
    start_line: number;
    end_line: number;
    total_lines: number;
    content: string;
  };
  full_log_path: string;
};

/** The parts of a workflow run that say where the commit it ran came from. */
type CiRunSource = {
  id: number;
  head_repository?: { full_name: string } | null;
  pull_requests?: { number: number }[] | null;
  actor?: { login: string; type: string } | null;
};

/**
 * Mark the run when the CI logs it is about to read were printed by code from somebody
 * without write access. Re-running a workflow does not change whose commit it runs, so
 * the trigger of the run is no evidence: a head repository other than this one (a fork)
 * always marks; otherwise the author of the pull request the run belongs to is checked, and
 * for a push to a branch of this repository, the account that pushed it. A source that
 * cannot be determined marks, since a failed lookup is untrusted.
 */
async function noteCiLogSource(ctx: GitHubToolContext, run: CiRunSource): Promise<void> {
  if (ctx.toolState.untrustedTextReason !== undefined) return;
  const what = `the CI logs of workflow run ${run.id}`;
  const head = run.head_repository?.full_name;
  if (!head || head.toLowerCase() !== `${ctx.repo.owner}/${ctx.repo.name}`.toLowerCase()) {
    await noteReadFrom(
      ctx,
      {},
      `${what} (${head ? `from fork ${head}` : "head repository unknown"})`,
    );
    return;
  }
  const pr = run.pull_requests?.[0];
  if (!pr) {
    await noteReadFrom(ctx, { login: run.actor?.login, type: run.actor?.type }, what);
    return;
  }
  try {
    const { data } = await ctx.octokit.rest.pulls.get({
      owner: ctx.repo.owner,
      repo: ctx.repo.name,
      pull_number: pr.number,
    });
    await noteReadFrom(
      ctx,
      { login: data.user?.login, association: data.author_association, type: data.user?.type },
      `${what} of pull request #${pr.number}`,
    );
  } catch {
    await noteReadFrom(ctx, {}, `${what} of pull request #${pr.number} (author unknown)`);
  }
}

export function GetCheckSuiteLogsTool(ctx: GitHubToolContext) {
  return tool({
    name: "get_check_suite_logs",
    description:
      "get workflow run logs for a failed check suite. returns a log_index of interesting lines, " +
      "a curated excerpt, and full_log_path for deeper investigation. " +
      "pass check_suite.id from the webhook payload.",
    parameters: GetCheckSuiteLogs,
    execute: execute(async (params) => {
      const check_suite_id = params.check_suite_id;

      // get workflow runs for this specific check suite
      const workflowRuns = await ctx.octokit.paginate(
        ctx.octokit.rest.actions.listWorkflowRunsForRepo,
        {
          owner: ctx.repo.owner,
          repo: ctx.repo.name,
          check_suite_id,
          per_page: 100,
          request: { signal: AbortSignal.timeout(10_000) },
        },
      );

      const failedRuns = workflowRuns.filter((run) => run.conclusion === "failure");

      if (failedRuns.length === 0) {
        return {
          check_suite_id,
          message: "no failed workflow runs found for this check suite",
          failed_jobs: [],
        };
      }

      // the logs are what the workflow in the commit under test printed: judge where that
      // commit came from, not who last started or re-ran the run
      for (const run of failedRuns) await noteCiLogSource(ctx, run);

      // setup logs directory
      const tempDir = getTempDir();
      // a fresh directory: the shell can write to the temp dir, so a fixed name could be a planted link
      const logsDir = mkdtempSync(join(tempDir, "ci-logs-"));

      // List each failed run's jobs concurrently, then flatten to ONE list of
      // failed jobs before fetching any logs. The nesting used to be two serial
      // loops — for each run, for each job, download the whole log and analyse it —
      // so a suite with four failed runs of three failed jobs each paid twelve
      // round-trips end to end, every one of them allowed 10s. This tool is reached
      // in exactly the situation (a broken build the agent is trying to fix) where
      // the wait is most visible, and several failed jobs is the common case here,
      // not the edge case.
      const jobLists = await mapWithConcurrency(failedRuns, RUN_LIST_CONCURRENCY, (run) =>
        ctx.octokit.paginate(ctx.octokit.rest.actions.listJobsForWorkflowRun, {
          owner: ctx.repo.owner,
          repo: ctx.repo.name,
          run_id: run.id,
          request: { signal: AbortSignal.timeout(10_000) },
        }),
      );
      const failedJobs = jobLists.flat().filter((job) => job.conclusion === "failure");

      // Settled, not all-or-nothing: one job whose log 404s or times out must not
      // lose the other eleven — the agent can still work from the logs that did
      // arrive. Each failure is logged, as before, rather than silently dropped.
      const settled = await mapWithConcurrencySettled(
        failedJobs,
        LOG_FETCH_CONCURRENCY,
        async (job): Promise<JobLogResult> => {
          // the endpoint 302s to the log blob; Octokit follows it and returns the
          // body — a string for a text/* content type, an ArrayBuffer otherwise.
          const { data } = await ctx.octokit.rest.actions.downloadJobLogsForWorkflowRun({
            owner: ctx.repo.owner,
            repo: ctx.repo.name,
            job_id: job.id,
            request: { signal: AbortSignal.timeout(10_000) },
          });
          const logsText = capJobLog(
            typeof data === "string" ? data : Buffer.from(data as ArrayBuffer).toString("utf8"),
          );

          // write full log to disk
          const logPath = writeToolOutputFile(logsDir, `job-${job.id}.log`, logsText);

          // analyze log
          const analysis = analyzeLog(logsText, 80);

          // get failed steps
          const failedSteps =
            job.steps
              ?.filter((s) => s.conclusion === "failure")
              .map((s) => `Step ${s.number}: ${s.name}`) ?? [];

          log.debug(`analyzed logs for job ${job.name}: ${analysis.index.length} indexed lines`);

          return {
            job_id: job.id,
            job_name: job.name,
            job_url: job.html_url ?? "",
            failed_steps: failedSteps,
            // the same outsider-chosen log, as one-line extracts: fenced like the excerpt
            log_index: analysis.index.map((entry) => ({
              ...entry,
              content: fenceUntrusted(`CI job log line ${entry.line} — ${job.name}`, entry.content),
            })),
            excerpt: {
              start_line: analysis.excerpt.startLine,
              end_line: analysis.excerpt.endLine,
              total_lines: analysis.totalLines,
              // LLM01. This is stdout from a workflow defined in the branch
              // under review — on a fork PR, ~80 lines an outside contributor
              // chose, arriving as free prose in the middle of a tool result.
              // Fenced rather than neutralised: the excerpt is diagnostic and
              // must stay byte-faithful to be useful, and the fence bounds it
              // without editing it. `fenceUntrusted` defangs its own marker
              // phrase, so the log cannot close the quarantine it sits in.
              content: fenceUntrusted(`CI job log — ${job.name}`, analysis.excerpt.content),
            },
            full_log_path: logPath,
          };
        },
      );

      const jobResults: JobLogResult[] = [];
      for (const [index, outcome] of settled.entries()) {
        if (outcome.ok) {
          jobResults.push(outcome.value);
        } else {
          log.info(`failed to fetch logs for job ${failedJobs[index]?.id}: ${outcome.error}`);
        }
      }

      return {
        _instructions: {
          overview:
            "this result contains CI failure information. use log_index to find interesting lines, then read full_log_path for details.",
          fields: {
            log_index:
              "array of interesting lines (errors, warnings, failures) with line numbers. use these to navigate the full log.",
            excerpt:
              "a curated ~80 line window around the last error. may not show all failures if they occur in different places.",
            full_log_path:
              "path to the complete log file. read specific line ranges using the line numbers from log_index.",
            failed_steps:
              "which CI steps failed. read the workflow yml to understand what commands these steps run.",
          },
          workflow: [
            "1. scan log_index to see where errors/warnings/failures are located",
            "2. read excerpt for immediate context",
            "3. if excerpt doesn't show what you need, read specific line ranges from full_log_path",
            "4. check failed_steps to understand what command failed",
          ],
        },
        check_suite_id,
        repo: `${ctx.repo.owner}/${ctx.repo.name}`,
        failed_jobs: jobResults,
      };
    }),
  });
}
