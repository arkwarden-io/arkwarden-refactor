// SPDX-License-Identifier: AGPL-3.0-or-later

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { AzureDevOpsClient, type AzureDevOpsClientOptions } from "#app/host/azureDevOps/client";
import { azureDevOpsCiContext } from "#app/host/azureDevOps/context";
import { AzureDevOpsLog } from "#app/host/azureDevOps/log";
import type { Env } from "#app/host/env";
import {
  type CiLog,
  type GitHostClient,
  type HostPullRequest,
  type NewStatus,
  StaleStatusError,
} from "#app/host/types";
import type { RepositoryVisibility } from "#app/host/visibility";

/**
 * Reports an `assess` verdict to Azure Pipelines and, on a pull request build, to the pull
 * request. The gate is read-only: it reports, and changes nothing in the repository.
 *
 * - Pipeline outputs `findings_gate`, `posture` and `concerns`, readable by later jobs.
 * - The Markdown report on the run's summary page.
 * - On a pull request: the `arkwarden/findings-gate` status a "Status check" branch policy can
 *   require, then one summary thread. The previous run's summary thread is resolved, so only the
 *   latest stays active.
 *
 * A fork's pull request is scanned but nothing is posted to it: a fork is scan-only.
 * The build's own result still gates it. A fork flag the agent did not set is not a "no": the
 * host is asked, and a pull request it cannot vouch for is treated as a fork.
 *
 * The pull request's current source commit is read first, as the GitLab gate reads the live head:
 * a build whose commit (`System.PullRequest.SourceCommitId`) is not it, or is unknown, posts
 * neither the status nor the thread and resolves nothing, so a slow build for an older push cannot
 * leave a stale "fail" thread or resolve the newer build's summary. The build's own result still
 * gates it, and the newer build posts. The status itself goes on the iteration whose source commit
 * this build scanned, which also refuses a commit the pull request no longer has.
 */

export type GateVerdict = "pass" | "fail" | "inconclusive";

export interface GateReport {
  readonly verdict: GateVerdict;
  readonly posture: string;
  readonly concerns: number;
  /** One line, e.g. `arkwarden: action-required — 3 open concerns`. */
  readonly line: string;
  readonly markdown: string;
}

export interface GateReportDeps {
  readonly env: Env;
  readonly log?: CiLog;
  readonly client?: (options: AzureDevOpsClientOptions) => GitHostClient;
  readonly writeFile?: (path: string, text: string) => void;
}

/** The status name; a branch policy refers to it as `arkwarden/findings-gate`. */
const FINDINGS_GATE_STATUS = "findings-gate";
/** Thread property that marks our summary thread, so a re-run finds it. */
export const SUMMARY_PROPERTY = "arkwarden.findingsGate";

/** Azure DevOps caps a comment at 150 000 characters; stay well under it. */
const MAX_THREAD_BODY = 140_000;
/** Status descriptions show on one line in the pull request; keep them short. */
const MAX_DESCRIPTION = 200;

const STATUS_STATE: Record<GateVerdict, NewStatus["state"]> = {
  pass: "success",
  fail: "failure",
  // The step exits 2, so the gate blocks: an unverified tree must not read as passed.
  inconclusive: "error",
};

/**
 * The project's visibility, before anything is printed. Azure Pipelines states none in the
 * environment, so it is read from the repository (its project's `visibility`) with
 * `SYSTEM_ACCESSTOKEN` when the step maps it. Without the token, or when the read fails, it is
 * unknown (`undefined`), which the caller treats as public. Never throws.
 */
export async function azureDevOpsProjectVisibility(
  env: Env,
  client: (options: AzureDevOpsClientOptions) => GitHostClient = (options) =>
    new AzureDevOpsClient(options),
): Promise<RepositoryVisibility | undefined> {
  const token = env.SYSTEM_ACCESSTOKEN;
  if (token === undefined || token === "") return undefined;
  try {
    const ctx = azureDevOpsCiContext(env);
    const repositoryId = ctx.repo.id;
    if (repositoryId === undefined) return undefined;
    const repository = await client({
      baseUrl: ctx.apiUrl,
      project: env.SYSTEM_TEAMPROJECTID || env.SYSTEM_TEAMPROJECT || "",
      repositoryId,
      auth: { type: "bearer", token },
    }).getRepository();
    return repository.isPrivate ? "private" : "public";
  } catch {
    return undefined;
  }
}

export async function reportGateToAzureDevOps(
  report: GateReport,
  deps: GateReportDeps,
): Promise<void> {
  const { env } = deps;
  const log = deps.log ?? new AzureDevOpsLog();
  const ctx = azureDevOpsCiContext(env);

  log.setOutput("findings-gate", report.verdict);
  log.setOutput("posture", report.posture);
  log.setOutput("concerns", String(report.concerns));

  const summaryPath = join(ctx.tempDir, "arkwarden-findings-gate.md");
  (deps.writeFile ?? ((path, text) => writeFileSync(path, text, "utf8")))(
    summaryPath,
    report.markdown,
  );
  log.uploadSummary(summaryPath);

  if (report.verdict === "fail") log.error(report.line);
  else if (report.verdict === "inconclusive") log.error(`${report.line} (inconclusive)`);

  const pr = ctx.pullRequest;
  if (pr?.number === undefined) {
    log.info("not a pull request build: no status or thread posted");
    return;
  }
  if (pr.isFork === true) {
    log.info("pull request from a fork: scanned only, nothing posted to it");
    return;
  }

  const token = env.SYSTEM_ACCESSTOKEN;
  if (token === undefined || token === "") {
    throw new Error(
      "SYSTEM_ACCESSTOKEN is not set: map it on the step (env: SYSTEM_ACCESSTOKEN: $(System.AccessToken))",
    );
  }
  log.setSecret(token);

  const repositoryId = ctx.repo.id;
  if (repositoryId === undefined) throw new Error("Build.Repository.ID is not set");
  const client = (deps.client ?? ((options) => new AzureDevOpsClient(options)))({
    baseUrl: ctx.apiUrl,
    // The id survives a project rename; the context has already required the name.
    project: env.SYSTEM_TEAMPROJECTID || env.SYSTEM_TEAMPROJECT || "",
    repositoryId,
    auth: { type: "bearer", token },
  });

  let read: HostPullRequest | undefined;
  if (pr.isFork === undefined) {
    read = await readPullRequest(client, pr.number, log);
    if (read === undefined || read.isFork) {
      log.info("pull request from a fork, or not known to be from this repository: nothing posted");
      return;
    }
  }
  const scanned = pr.headSha;
  if (scanned === undefined) {
    log.warning(
      "System.PullRequest.SourceCommitId is not set, so the verdict cannot be tied to the commit it was reached on: no status or thread posted",
    );
    return;
  }
  const current = (read ?? (await client.getPullRequest(pr.number))).headSha;
  if (current === undefined) {
    log.warning(
      `the current commit of pull request #${pr.number} could not be read, so this verdict cannot be tied to it: no status or thread posted`,
    );
    return;
  }
  if (current.toLowerCase() !== scanned.toLowerCase()) {
    log.warning(
      `the pull request has a newer commit than ${scanned.slice(0, 7)} (superseded): no status or thread posted for this build`,
    );
    return;
  }

  // The status first: it is what the branch policy gates on.
  try {
    await client.setStatus(pr.number, {
      name: FINDINGS_GATE_STATUS,
      state: STATUS_STATE[report.verdict],
      description: shorten(report.line, MAX_DESCRIPTION),
      targetUrl: ctx.run.url,
      commitSha: scanned,
    });
  } catch (error) {
    if (!(error instanceof StaleStatusError)) throw error;
    log.warning(
      `the pull request has a newer commit than ${scanned.slice(0, 7)} (superseded): no status or thread posted for this build`,
    );
    return;
  }

  const previous = (await client.listThreads(pr.number)).filter(
    (thread) => thread.state === "open" && thread.properties[SUMMARY_PROPERTY] !== undefined,
  );
  await client.createThread(pr.number, {
    body: shorten(
      report.markdown,
      MAX_THREAD_BODY,
      "\n\n…the full report is on the run's summary page.",
    ),
    properties: { [SUMMARY_PROPERTY]: ctx.run.id },
  });
  for (const thread of previous) await client.setThreadResolved(pr.number, thread.id, true);
}

/** The pull request as the host has it; undefined (treated as a fork) when the fork flag is unset and the read fails. */
async function readPullRequest(
  client: GitHostClient,
  number: number,
  log: CiLog,
): Promise<HostPullRequest | undefined> {
  try {
    return await client.getPullRequest(number);
  } catch (error) {
    log.warning(
      `System.PullRequest.IsFork is not set and the pull request could not be read to check for a fork: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

function shorten(text: string, max: number, tail = "…"): string {
  return text.length <= max ? text : text.slice(0, max - tail.length) + tail;
}
