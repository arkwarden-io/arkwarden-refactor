// SPDX-License-Identifier: AGPL-3.0-or-later

import { join } from "node:path";
import type { GateReport } from "#app/host/azureDevOps/gateReport";
import type { Env } from "#app/host/env";
import { GitLabClient, type GitLabClientOptions, gitlabVisibility } from "#app/host/gitlab/client";
import { gitlabCiContext } from "#app/host/gitlab/context";
import { GitLabLog, OUTPUTS_FILE, writeOwnFile } from "#app/host/gitlab/log";
import type { CiLog, GitHostClient } from "#app/host/types";
import type { RepositoryVisibility } from "#app/host/visibility";

/**
 * Reports an `assess` verdict to a GitLab job and, on a merge request pipeline, to the merge
 * request. The gate is read-only, like the Azure DevOps gate it mirrors: it reports, and changes
 * nothing in the repository.
 *
 * - Outputs `findings_gate`, `posture` and `concerns` in `arkwarden.env`, which the template
 *   publishes as a dotenv report for later jobs.
 * - The Markdown report in `arkwarden-findings-gate.md`, published as a job artifact.
 * - On a merge request: one summary thread, found again on a re-run by a hidden marker and the
 *   token's own author name. The previous run's thread is resolved so only the latest stays open,
 *   and a passing run's thread is resolved at once, so "All threads must be resolved" blocks a
 *   merge only while the gate does not pass.
 *
 * No commit status is posted: the job's own result is the gate, and a required
 * "Pipelines must succeed" turns a failed job into a blocked merge. A fork's merge request is
 * scanned but nothing is posted to it, and the job result still gates it.
 *
 * The thread speaks for the commit this job scanned. A job whose commit is no longer the merge
 * request's head (a newer push replaced it) posts nothing, so a slow job for an older push cannot
 * leave a stale thread open or resolve the newer run's. Only a thread of an older job is resolved.
 */

/** The summary file, next to the outputs, for the template to publish. */
const SUMMARY_FILE = "arkwarden-findings-gate.md";
/** Thread property that marks our summary thread, so a re-run finds it. */
const SUMMARY_PROPERTY = "arkwarden.findingsGate";

/** A comment may be a million characters; a summary this long is unreadable anyway. */
const MAX_THREAD_BODY = 100_000;

export interface GitLabGateReportDeps {
  readonly env: Env;
  readonly log?: CiLog;
  readonly client?: (options: GitLabClientOptions) => GitHostClient;
  readonly writeFile?: (path: string, text: string) => void;
}

/**
 * The token the gate posts with. `CI_JOB_TOKEN` is not one: it is read-only for merge request
 * notes and cannot create them (docs.gitlab.com/ci/jobs/ci_job_token, read 2026-12-07), so
 * finding only that is named as the setup error it is.
 */
export function tokenOf(env: Env): string {
  const token = env.ARKWARDEN_GITLAB_TOKEN;
  if (token !== undefined && token !== "") return token;
  if (env.CI_JOB_TOKEN !== undefined && env.CI_JOB_TOKEN !== "") {
    throw new Error(
      "ARKWARDEN_GITLAB_TOKEN is not set, and CI_JOB_TOKEN cannot post merge request notes: create a service account token with the api scope and store it as a masked CI/CD variable named ARKWARDEN_GITLAB_TOKEN (see docs/gitlab.md)",
    );
  }
  throw new Error(
    "ARKWARDEN_GITLAB_TOKEN is not set: store a service account token with the api scope as a masked CI/CD variable (see docs/gitlab.md)",
  );
}

/**
 * The project's visibility, before anything is printed: `CI_PROJECT_VISIBILITY` when the job
 * states it, else the project as the token reads it (`isPrivate`), else unknown (`undefined`),
 * which the caller treats as public. An `internal` project counts as public (`gitlabVisibility`).
 * Never throws: a visibility it cannot learn is unknown.
 */
export async function gitlabProjectVisibility(
  env: Env,
  client: (options: GitLabClientOptions) => GitHostClient = (options) => new GitLabClient(options),
): Promise<RepositoryVisibility | undefined> {
  const stated = gitlabVisibility(env.CI_PROJECT_VISIBILITY);
  if (stated) return stated;
  try {
    const ctx = gitlabCiContext(env);
    const projectId = ctx.repo.id;
    if (projectId === undefined) return undefined;
    const project = await client({
      apiUrl: ctx.apiUrl,
      projectId,
      token: tokenOf(env),
    }).getRepository();
    return project.isPrivate ? "private" : "public";
  } catch {
    return undefined;
  }
}

export async function reportGateToGitLab(
  report: GateReport,
  deps: GitLabGateReportDeps,
): Promise<void> {
  const { env } = deps;
  const ctx = gitlabCiContext(env);
  const log = deps.log ?? new GitLabLog({ outputsPath: join(ctx.workspace, OUTPUTS_FILE) });

  log.setOutput("findings-gate", report.verdict);
  log.setOutput("posture", report.posture);
  log.setOutput("concerns", String(report.concerns));

  const summaryPath = join(ctx.tempDir, SUMMARY_FILE);
  (deps.writeFile ?? writeOwnFile)(summaryPath, report.markdown);
  log.uploadSummary(summaryPath);

  if (report.verdict === "fail") log.error(report.line);
  else if (report.verdict === "inconclusive") log.error(`${report.line} (inconclusive)`);

  const mr = ctx.pullRequest;
  if (mr?.number === undefined) {
    log.info("not a merge request pipeline: no thread posted");
    return;
  }
  if (mr.isFork !== false) {
    // `undefined` (the environment does not say) is treated as a fork: nothing is posted.
    log.info("merge request from a fork: scanned only, nothing posted to it");
    return;
  }

  const token = tokenOf(env);
  log.setSecret(token);
  const projectId = ctx.repo.id;
  if (projectId === undefined) throw new Error("CI_PROJECT_ID is not set");
  const client = (deps.client ?? ((options) => new GitLabClient(options)))({
    apiUrl: ctx.apiUrl,
    projectId,
    token,
  });

  const scanned = mr.headSha;
  if (scanned === undefined) {
    log.warning(
      "CI_MERGE_REQUEST_SOURCE_BRANCH_SHA is not set, so the verdict cannot be tied to the commit it was reached on: no thread posted",
    );
    return;
  }
  const current = (await client.getPullRequest(mr.number)).headSha;
  if (current === undefined) {
    log.warning(
      `the current commit of merge request !${mr.number} could not be read, so this verdict cannot be tied to it: no thread posted`,
    );
    return;
  }
  if (current.toLowerCase() !== scanned.toLowerCase()) {
    log.warning(
      `the merge request has a newer commit than ${scanned.slice(0, 7)} (superseded): no thread posted for this job`,
    );
    return;
  }

  // Only a thread of an older job: job ids only grow, so a newer one belongs to a run that scanned
  // newer code, and this run must not resolve it.
  const thisJob = Number(ctx.run.id);
  const previous = (await client.listThreads(mr.number)).filter((thread) => {
    const job = Number(thread.properties[SUMMARY_PROPERTY]);
    return thread.state === "open" && Number.isInteger(job) && job < thisJob;
  });
  const created = await client.createThread(mr.number, {
    body: shorten(
      report.markdown,
      MAX_THREAD_BODY,
      "\n\n…the full report is the job's artifact arkwarden-findings-gate.md.",
    ),
    properties: { [SUMMARY_PROPERTY]: ctx.run.id },
  });

  // Housekeeping, not the verdict: a token that may comment but not resolve (Reporter, plan
  // spike GL-S3) still gets its summary posted, and the failure is named.
  const stale = previous.map((thread) => thread.id);
  if (report.verdict === "pass") stale.push(created);
  for (const id of stale) {
    try {
      await client.setThreadResolved(mr.number, id, true);
    } catch (error) {
      log.warning(
        `could not resolve thread ${id} on merge request !${mr.number}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

function shorten(text: string, max: number, tail = "…"): string {
  return text.length <= max ? text : text.slice(0, max - tail.length) + tail;
}
