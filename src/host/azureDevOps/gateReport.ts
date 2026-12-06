// SPDX-License-Identifier: AGPL-3.0-or-later

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { AzureDevOpsClient, type AzureDevOpsClientOptions } from "#app/host/azureDevOps/client";
import { azureDevOpsCiContext } from "#app/host/azureDevOps/context";
import { AzureDevOpsLog } from "#app/host/azureDevOps/log";
import type { Env } from "#app/host/env";
import type { CiLog, GitHostClient, NewStatus } from "#app/host/types";

/**
 * Reports an `assess` verdict to Azure Pipelines and, on a pull request build, to the pull
 * request: the read-only gate of plan phase P1 (`plans/infraweaver-azure-devops-plan`, section 5).
 *
 * - Pipeline outputs `findings_gate`, `posture` and `concerns`, readable by later jobs.
 * - The Markdown report on the run's summary page.
 * - On a pull request: the `arkwarden/findings-gate` status a "Status check" branch policy can
 *   require, then one summary thread. The previous run's summary thread is resolved, so only the
 *   latest stays active.
 *
 * A fork's pull request is scanned but nothing is posted to it (plan: "a fork PR is scan-only").
 * The build's own result still gates it.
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
export const FINDINGS_GATE_STATUS = "findings-gate";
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

  // The status first: it is what the branch policy gates on.
  await client.setStatus(pr.number, {
    name: FINDINGS_GATE_STATUS,
    state: STATUS_STATE[report.verdict],
    description: shorten(report.line, MAX_DESCRIPTION),
    targetUrl: ctx.run.url,
  });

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

function shorten(text: string, max: number, tail = "…"): string {
  return text.length <= max ? text : text.slice(0, max - tail.length) + tail;
}
