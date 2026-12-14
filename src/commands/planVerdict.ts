import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as core from "@actions/core";
import { errorMessage } from "@arkwarden/core/errors";
import arg from "arg";
import { GitHubClient } from "#app/host/github/client";
import { NEEDS_HUMAN_LABEL } from "#app/mcp/guardrails/requiredLabels";
import { isEngineBot } from "#app/mcp/outsiderText";
import { parsePlanBundle } from "#app/mcp/terraform/planBundle";
import { buildVerdict, VERDICT_MARKER, verdictMarkdown } from "#app/mcp/terraform/planVerdict";
import {
  AzureDevOpsClient,
  AzureDevOpsLog,
  azureDevOpsCiContext,
  type CiLog,
  type Env,
  type GitHostClient,
  type GitHostWriter,
  GitLabClient,
  GitLabLog,
  gitlabCiContext,
  guardGitLabStdio,
  guardStdio,
  OUTPUTS_FILE,
  StaleStatusError,
  type StdioGuard,
  tokenOf,
} from "#app/scan/index";
import { createOctokit, type OctokitWithPlugins } from "#app/utils/github/github";
import { liveEnv, runnerEnv } from "#app/utils/processEnv";

/**
 * `arkwarden-refactor plan-verdict <bundle.json>` — the verdict job of a split
 * workflow: no cloud credentials, no model. It applies the rules the plan tool
 * applies ([[buildVerdict]]: stateful destroy/replace against `allow_replace`, blast
 * radius, idempotency) to the bundle a credentials job wrote, and says the result
 * twice: as JSON for the workflow and as the markdown a pull request shows.
 *
 * Without `--post` it only writes. With `--post --pr <n>` it also, on GitHub:
 *   - posts the verdict as a comment (an earlier one of its own is updated in place),
 *   - sets the commit status `arkwarden/plan-verdict` (success on a pass, failure otherwise),
 *   - adds the `needs-human` label when the verdict fails or wants a person,
 *   - with `--mark-ready`, takes a draft pull request out of draft, but only for a pass
 *     that needs no one (agent pull requests open as drafts until this).
 * It posts nothing when the pull request's head is not the commit the bundle was taken
 * of (the plan describes code that is no longer there) and exits non-zero; a failed
 * post also exits non-zero, so a required check never reads as passed for want of a
 * status that did not arrive.
 *
 * The token is `GITHUB_TOKEN`: `pull-requests: write` for the comment, label and
 * ready-for-review call, `statuses: write` (or `checks`) for the status.
 *
 * With `--report-to azure-devops|gitlab` it runs in that host's pipeline instead: the
 * `verdict` and `needs_human` outputs go to the host (an output variable, or `arkwarden.env`),
 * and `--post` goes through the host seam. It posts one verdict thread on the pull request and
 * resolves the previous one. On Azure DevOps it also sets the `arkwarden/plan-verdict` status a
 * Status check policy can require. On GitLab, where the job result is the gate (as for the
 * findings gate), it posts no status, and it resolves its own thread at once on a pass that needs
 * no one. It adds the `needs-human` label by the same rule as on GitHub; `--mark-ready` is
 * GitHub only. The token is the host's own:
 * `SYSTEM_ACCESSTOKEN` on Azure DevOps, `ARKWARDEN_GITLAB_TOKEN` on GitLab.
 *
 * Exit: 0 when a verdict was reached (read it from the output; `--exit-code` makes a
 * `fail` exit 1), 1 on any error, 2 on bad arguments.
 */

const USAGE = `usage: <prog> plan-verdict <bundle.json> [options]

Judge a plan bundle by rule (no credentials, no model) and say so.

options:
  --allow-replace <list>  addresses, globs or * the operator allows to be destroyed or replaced
  --expect-sha <sha>      refuse a bundle of any other commit
  --expect-sha256 <hex>   refuse a bundle whose file does not hash to this (the plan job's output)
  --out <file>            write the verdict JSON here (default: stdout)
  --markdown-out <file>   write the comment body here
  --exit-code             exit 1 when the verdict is fail
  --post                  post the comment, status and label on the pull request
                          (needs --expect-sha and --expect-sha256, so the bundle is bound)
  --pr <number>           the pull request (required with --post)
  --repo <owner/name>     the repository (default: GITHUB_REPOSITORY)
  --mark-ready            with --post: take a draft out of draft on a pass that needs no one
  --report-to <host>      azure-devops or gitlab: set that pipeline's outputs and post there
                          (--mark-ready and --repo are GitHub only)
  -h, --help              show help`;

const STATUS_NAME = "plan-verdict";
/** Thread property that marks our verdict thread on a host posted through the seam, so a re-run finds it. */
export const VERDICT_PROPERTY = "arkwarden.planVerdict";

const REPORT_TARGETS = ["azure-devops", "gitlab"] as const;
type ReportTarget = (typeof REPORT_TARGETS)[number];
function isReportTarget(value: string): value is ReportTarget {
  return (REPORT_TARGETS as readonly string[]).includes(value);
}

/** What posting through the seam calls: the client, and the writer's label call. */
type SeamClient = GitHostClient & Pick<GitHostWriter, "addLabels">;

/** Injected for tests. With `env` set no stdio guard is installed. */
interface HostDeps {
  readonly env?: Env;
  readonly log?: CiLog;
  readonly client?: SeamClient;
}

export async function runPlanVerdictCli(
  params: { args: string[]; prog: string; showHelp?: boolean },
  deps: { octokit?: OctokitWithPlugins } & HostDeps = {},
): Promise<void> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(params.args);
  } catch (error) {
    console.error(`plan-verdict: ${errorMessage(error)}\n`);
    console.error(USAGE.replace("<prog>", params.prog));
    process.exitCode = 2;
    return;
  }
  if (params.showHelp || parsed["--help"]) {
    console.log(USAGE.replace("<prog>", params.prog));
    return;
  }
  const bundlePath = parsed._[0];
  const pr = parsed["--pr"];
  if (!bundlePath || parsed._.length > 1 || (parsed["--post"] === true && pr === undefined)) {
    console.error("plan-verdict: exactly one bundle is required, and --post needs --pr\n");
    console.error(USAGE.replace("<prog>", params.prog));
    process.exitCode = 2;
    return;
  }
  // Without both bindings nothing ties the bundle to the plan job's output or to the commit it
  // was taken of, and a post can take the pull request out of draft: refuse to post unbound.
  if (
    parsed["--post"] === true &&
    (parsed["--expect-sha"] === undefined || parsed["--expect-sha256"] === undefined)
  ) {
    console.error("plan-verdict: --post needs both --expect-sha and --expect-sha256\n");
    console.error(USAGE.replace("<prog>", params.prog));
    process.exitCode = 2;
    return;
  }
  const reportTo = parsed["--report-to"];
  if (
    reportTo !== undefined &&
    (!isReportTarget(reportTo) || parsed["--mark-ready"] === true || parsed["--repo"] !== undefined)
  ) {
    console.error(
      `plan-verdict: --report-to takes ${REPORT_TARGETS.join(" or ")}, and --mark-ready and --repo are GitHub only\n`,
    );
    console.error(USAGE.replace("<prog>", params.prog));
    process.exitCode = 2;
    return;
  }
  // The pipeline acts on logging commands anywhere in this process's output, and the plan the
  // pull request produced (resource addresses, error text) reaches it: neutralise all of it, as
  // `assess --report-to` does.
  const guard: StdioGuard | undefined =
    reportTo === undefined || deps.env !== undefined
      ? undefined
      : reportTo === "gitlab"
        ? guardGitLabStdio()
        : guardStdio();
  try {
    if (statSync(bundlePath).size > 256 * 1024 * 1024)
      throw new Error("the plan bundle is far too large");
    const bytes = readFileSync(bundlePath);
    const digest = parsed["--expect-sha256"];
    if (
      digest !== undefined &&
      createHash("sha256").update(bytes).digest("hex") !== digest.trim().toLowerCase()
    ) {
      throw new Error(
        "the bundle does not hash to the expected digest, so it is not the one the plan job wrote",
      );
    }
    const bundle = parsePlanBundle(bytes.toString("utf8"));
    const expected = parsed["--expect-sha"];
    if (expected !== undefined && expected !== bundle.sha) {
      throw new Error(
        `the bundle was taken of commit ${bundle.sha.slice(0, 12)}, not of the expected commit ${expected.slice(0, 12)}`,
      );
    }
    const allow = (parsed["--allow-replace"] ?? "")
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const verdict = buildVerdict(bundle, allow);
    const markdown = verdictMarkdown(verdict);

    const json = `${JSON.stringify(verdict, null, 2)}\n`;
    const out = parsed["--out"];
    if (out === undefined) console.log(json.trimEnd());
    else writeFileSync(out, json);
    const mdOut = parsed["--markdown-out"];
    if (mdOut !== undefined) writeFileSync(mdOut, markdown);
    if (reportTo !== undefined) {
      const env = deps.env ?? liveEnv();
      const log = deps.log ?? hostLog(reportTo, env, guard);
      log.setOutput("verdict", verdict.verdict);
      log.setOutput("needs-human", String(verdict.needs_human));
      if (parsed["--post"] === true && pr !== undefined) {
        await postThroughSeam({
          client: deps.client ?? hostClient(reportTo, env, log),
          postsStatus: reportTo === "azure-devops",
          log,
          pr,
          markdown,
          verdict,
        });
      }
    } else if (runnerEnv.GITHUB_ACTIONS === "true") {
      core.setOutput("verdict", verdict.verdict);
      core.setOutput("needs-human", String(verdict.needs_human));
    }

    if (reportTo === undefined && parsed["--post"] === true && pr !== undefined) {
      await post({
        octokit: deps.octokit,
        repo: parsed["--repo"],
        pr,
        markdown,
        verdict,
        markReady: parsed["--mark-ready"] === true,
      });
    }
    if (verdict.verdict === "fail" && parsed["--exit-code"] === true) process.exitCode = 1;
  } catch (error) {
    // the message names the problem, never the document
    console.error(`plan-verdict: ${errorMessage(error)}`);
    process.exitCode = 1;
  } finally {
    guard?.restore();
  }
}

function hostLog(target: ReportTarget, env: Env, guard: StdioGuard | undefined): CiLog {
  if (target === "gitlab") {
    return new GitLabLog({ outputsPath: join(gitlabCiContext(env).workspace, OUTPUTS_FILE) });
  }
  return new AzureDevOpsLog(guard === undefined ? undefined : (line) => guard.trusted(line));
}

function hostClient(target: ReportTarget, env: Env, log: CiLog): SeamClient {
  if (target === "gitlab") {
    const ctx = gitlabCiContext(env);
    const token = tokenOf(env);
    log.setSecret(token);
    if (ctx.repo.id === undefined) throw new Error("CI_PROJECT_ID is not set");
    return new GitLabClient({ apiUrl: ctx.apiUrl, projectId: ctx.repo.id, token });
  }
  const ctx = azureDevOpsCiContext(env);
  const token = env.SYSTEM_ACCESSTOKEN;
  if (token === undefined || token === "") {
    throw new Error(
      "SYSTEM_ACCESSTOKEN is not set: map it on the step (env: SYSTEM_ACCESSTOKEN: $(System.AccessToken))",
    );
  }
  log.setSecret(token);
  if (ctx.repo.id === undefined) throw new Error("Build.Repository.ID is not set");
  return new AzureDevOpsClient({
    baseUrl: ctx.apiUrl,
    project: env.SYSTEM_TEAMPROJECTID || env.SYSTEM_TEAMPROJECT || "",
    repositoryId: ctx.repo.id,
    auth: { type: "bearer", token },
  });
}

/**
 * Posts the verdict through the host seam (Azure DevOps, GitLab): the status first when the host
 * gates on one, then one thread and the `needs-human` label when the verdict wants a person,
 * then the previous verdict thread is resolved. Nothing is posted
 * when the pull request no longer stands on the planned commit.
 */
async function postThroughSeam(input: {
  client: SeamClient;
  /** Azure DevOps: a Status check policy requires the status. GitLab: the job result is the gate. */
  postsStatus: boolean;
  log: CiLog;
  pr: number;
  markdown: string;
  verdict: ReturnType<typeof buildVerdict>;
}): Promise<void> {
  const { client, verdict, pr } = input;
  const movedOn = (head: string | undefined) =>
    new Error(
      `pull request #${pr} has moved on to ${head === undefined ? "another commit" : head.slice(0, 12)}, not the planned commit ${verdict.sha.slice(0, 12)}: the plan no longer describes it, so nothing was posted`,
    );
  const head = (await client.getPullRequest(pr)).headSha;
  if (head === undefined || head.toLowerCase() !== verdict.sha.toLowerCase()) throw movedOn(head);
  if (input.postsStatus) {
    try {
      await client.setStatus(pr, {
        name: STATUS_NAME,
        state: verdict.verdict === "pass" ? "success" : "failure",
        description: statusDescription(verdict),
        commitSha: verdict.sha,
      });
    } catch (error) {
      if (error instanceof StaleStatusError) throw movedOn(undefined);
      throw error;
    }
  }
  const previous = (await client.listThreads(pr)).filter(
    (thread) => thread.state === "open" && thread.properties[VERDICT_PROPERTY] !== undefined,
  );
  // a thread is found by its property, so the HTML marker only shows: GitLab and Azure DevOps
  // render it as text, or GitLab makes it inert, so it is left out of the body
  const created = await client.createThread(pr, {
    body: input.markdown.replace(`${VERDICT_MARKER}\n`, ""),
    properties: { [VERDICT_PROPERTY]: verdict.sha },
  });
  // the same rule as on GitHub; a host whose pull requests carry no labels gets none
  if ((verdict.verdict === "fail" || verdict.needs_human) && client.capabilities.labels) {
    await client.addLabels(pr, [NEEDS_HUMAN_LABEL]);
  }
  const stale = previous.map((thread) => thread.id);
  // With no status, an open thread is what "all threads must be resolved" holds a merge on.
  if (!input.postsStatus && verdict.verdict === "pass" && !verdict.needs_human) stale.push(created);
  for (const id of stale) {
    try {
      await client.setThreadResolved(pr, id, true);
    } catch (error) {
      // housekeeping, not the verdict
      input.log.warning(`could not resolve thread ${id}: ${errorMessage(error)}`);
    }
  }
}

function statusDescription(verdict: ReturnType<typeof buildVerdict>): string {
  return verdict.verdict === "fail"
    ? `plan verdict: fail (${verdict.reasons.length} reason(s))`
    : verdict.needs_human
      ? "plan verdict: pass, needs a person to look"
      : "plan verdict: pass";
}

async function post(input: {
  octokit: OctokitWithPlugins | undefined;
  repo: string | undefined;
  pr: number;
  markdown: string;
  verdict: ReturnType<typeof buildVerdict>;
  markReady: boolean;
}): Promise<void> {
  const repoSlug = input.repo ?? runnerEnv.GITHUB_REPOSITORY;
  const [owner, name] = (repoSlug ?? "").split("/");
  if (!owner || !name) throw new Error("--repo (or GITHUB_REPOSITORY) must be owner/name");
  let octokit = input.octokit;
  if (!octokit) {
    const token = runnerEnv.GITHUB_TOKEN;
    if (!token)
      throw new Error("posting needs GITHUB_TOKEN (pull-requests: write, statuses: write)");
    octokit = createOctokit(token);
  }
  const coords = { owner, repo: name };
  const { data: pull } = await octokit.rest.pulls.get({ ...coords, pull_number: input.pr });
  if (pull.head.sha !== input.verdict.sha) {
    throw new Error(
      `pull request #${input.pr} has moved on to ${pull.head.sha.slice(0, 12)}, not the planned commit ${input.verdict.sha.slice(0, 12)}: the plan no longer describes it, so nothing was posted`,
    );
  }
  const client = new GitHubClient(octokit, { owner, name });
  const existing = (
    await octokit.paginate(octokit.rest.issues.listComments, {
      ...coords,
      issue_number: input.pr,
      per_page: 100,
    })
  ).find(
    (c) =>
      typeof c.body === "string" &&
      c.body.includes(VERDICT_MARKER) &&
      // only a comment the engine's own identity wrote: the marker is public, so anybody could
      // plant one and have it edited
      c.user?.type === "Bot" &&
      isEngineBot(c.user.login),
  );
  if (existing) {
    await octokit.rest.issues.updateComment({
      ...coords,
      comment_id: existing.id,
      body: input.markdown,
    });
  } else {
    await client.createThread(input.pr, { body: input.markdown });
  }
  const { verdict } = input;
  await client.setStatus(input.pr, {
    name: STATUS_NAME,
    state: verdict.verdict === "pass" ? "success" : "failure",
    description: statusDescription(verdict),
    commitSha: verdict.sha,
  });
  if (verdict.verdict === "fail" || verdict.needs_human) {
    await client.addLabels(input.pr, [NEEDS_HUMAN_LABEL]);
  }
  if (input.markReady && verdict.verdict === "pass" && !verdict.needs_human && pull.draft) {
    await octokit.graphql(
      "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { id } } }",
      { id: pull.node_id },
    );
  }
}

function parseArgs(argv: string[]) {
  return arg(
    {
      "--allow-replace": String,
      "--expect-sha": String,
      "--expect-sha256": String,
      "--out": String,
      "--markdown-out": String,
      "--exit-code": Boolean,
      "--post": Boolean,
      "--pr": Number,
      "--repo": String,
      "--mark-ready": Boolean,
      "--report-to": String,
      "--help": Boolean,
      "-h": "--help",
    },
    { argv, permissive: false },
  );
}
