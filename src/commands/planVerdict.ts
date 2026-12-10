import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import * as core from "@actions/core";
import { errorMessage } from "@arkwarden/core/errors";
import arg from "arg";
import { GitHubClient } from "#app/host/github/client";
import { NEEDS_HUMAN_LABEL } from "#app/mcp/guardrails/requiredLabels";
import { isEngineBot } from "#app/mcp/outsiderText";
import { parsePlanBundle } from "#app/mcp/terraform/planBundle";
import { buildVerdict, VERDICT_MARKER, verdictMarkdown } from "#app/mcp/terraform/planVerdict";
import { createOctokit, type OctokitWithPlugins } from "#app/utils/github/github";
import { runnerEnv } from "#app/utils/processEnv";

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
  --post                  post the comment, status and label on the pull request (GitHub)
  --pr <number>           the pull request (required with --post)
  --repo <owner/name>     the repository (default: GITHUB_REPOSITORY)
  --mark-ready            with --post: take a draft out of draft on a pass that needs no one
  -h, --help              show help`;

const STATUS_NAME = "plan-verdict";

export async function runPlanVerdictCli(
  params: { args: string[]; prog: string; showHelp?: boolean },
  deps: { octokit?: OctokitWithPlugins } = {},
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
    if (runnerEnv.GITHUB_ACTIONS === "true") {
      core.setOutput("verdict", verdict.verdict);
      core.setOutput("needs-human", String(verdict.needs_human));
    }

    if (parsed["--post"] === true && pr !== undefined) {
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
  }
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
    description:
      verdict.verdict === "fail"
        ? `plan verdict: fail (${verdict.reasons.length} reason(s))`
        : verdict.needs_human
          ? "plan verdict: pass, needs a person to look"
          : "plan verdict: pass",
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
      "--help": Boolean,
      "-h": "--help",
    },
    { argv, permissive: false },
  );
}
