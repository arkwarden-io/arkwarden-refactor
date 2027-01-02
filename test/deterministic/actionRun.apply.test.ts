// biome-ignore-all lint/suspicious/noAssignInExpressions: each route matches and keeps its groups
// REF-57: `@arkwarden apply` with the whole Action run against local stand-ins. The review's
// comments are seeded; GitHub's Git Data API is served over the bare repository, so what the apply
// wrote is read from its objects. Opt in with ARKWARDEN_ACTION_E2E=1.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renderCommentMarker } from "../../src/mcp/reviewMarkers.ts";
import {
  ACTION_E2E,
  AWS_PROVIDER,
  OFFICE_SSH,
  OPEN_SSH,
  PRIVATE_DB,
  PUBLIC_DB,
} from "../harness/actionScript.ts";
import {
  ark,
  OWNER,
  REPO,
  type Recorded,
  runAction,
  type StandIns,
  say,
  startStandIns,
} from "../harness/actionStandIns.ts";

const BASE = { "versions.tf": AWS_PROVIDER, "sg.tf": OFFICE_SSH, "db.tf": PRIVATE_DB };
const BOT = { login: "github-actions[bot]", type: "Bot" };

let s: StandIns | undefined;
afterEach(async () => {
  await s?.close();
  s = undefined;
});

const lineOf = (text: string, part: string) =>
  text.split("\n").findIndex((l) => l.includes(part)) + 1;

/** a review comment as the review writes one, on lines `from`..`to` of `text` */
function comment(
  id: number,
  path: string,
  span: [number, number],
  replacement: string,
  proven: boolean,
  head: string,
) {
  return {
    id,
    path,
    body: `finding\n\n\`\`\`suggestion\n${replacement}\n\`\`\`\n\n${renderCommentMarker({ kind: "finding", key: `k${id}`, proven })}`,
    user: BOT,
    original_commit_id: head,
    side: "RIGHT",
    original_start_line: span[0] === span[1] ? null : span[0],
    original_line: span[1],
  };
}

/** a pull request that opens SSH and the database, with its review already posted */
async function reviewedPullRequest() {
  const review: Record<string, unknown>[] = [];
  const replies: { id: number; body: string }[] = [];
  const resolved: string[] = [];
  const commits: Record<string, unknown>[] = [];
  let stand: StandIns;

  const bare = (args: string[], input?: string, index?: string) =>
    execFileSync("git", args, {
      cwd: stand.bare,
      encoding: "utf8",
      ...(input === undefined ? {} : { input }),
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "github-actions[bot]",
        GIT_AUTHOR_EMAIL: "bot@example.invalid",
        GIT_COMMITTER_NAME: "github-actions[bot]",
        GIT_COMMITTER_EMAIL: "bot@example.invalid",
        ...(index ? { GIT_INDEX_FILE: index } : {}),
      },
    });
  const ok = (body: unknown, status = 200) => ({ status, body });

  function github(r: Recorded) {
    const path = decodeURIComponent(r.path.replace(`/repos/${OWNER}/${REPO}`, ""));
    const body = r.body ? (JSON.parse(r.body) as Record<string, any>) : {};
    let m: RegExpExecArray | null;
    if (r.path === "/graphql") {
      if (String(body.query).includes("resolveReviewThread")) {
        resolved.push(body.variables.threadId);
        return ok({ data: {} });
      }
      if (!String(body.query).includes("reviewThreads")) return undefined;
      const nodes = review.map((c) => ({
        id: `T${String(c.id)}`,
        isResolved: resolved.includes(`T${String(c.id)}`),
        comments: {
          nodes: [
            {
              databaseId: c.id,
              body: c.body,
              author: { login: BOT.login, __typename: "Bot" },
            },
          ],
        },
      }));
      const page = { hasNextPage: false, endCursor: null };
      return ok({
        data: { repository: { pullRequest: { reviewThreads: { pageInfo: page, nodes } } } },
      });
    }
    if (path === "/pulls/7/comments" && r.method === "GET") return ok(review);
    if (path === "/pulls/7/files") {
      const names = bare(["diff", "--name-only", "main", "feature"]).split("\n").filter(Boolean);
      return ok(names.map((filename) => ({ filename, status: "modified" })));
    }
    if ((m = /^\/pulls\/7\/comments\/(\d+)\/replies$/.exec(path))) {
      replies.push({ id: Number(m[1]), body: body.body });
      return ok({ id: 1000 + replies.length }, 201);
    }
    if (/^\/issues\/comments\/\d+\/reactions$/.test(path)) return ok({ id: 1 }, 201);
    if ((m = /^\/git\/commits\/([0-9a-f]{40})$/.exec(path))) {
      return ok({ sha: m[1], tree: { sha: bare(["rev-parse", `${m[1]}^{tree}`]).trim() } });
    }
    if ((m = /^\/git\/trees\/([0-9a-f]{40})$/.exec(path))) {
      const tree = bare(["ls-tree", "-r", m[1]!])
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [meta, name] = line.split("\t") as [string, string];
          const [mode, type, sha] = meta.split(" ");
          return { mode, type, sha, path: name };
        });
      return ok({ tree });
    }
    if ((m = /^\/contents\/(.+)$/.exec(path))) {
      const ref = new URLSearchParams(r.query).get("ref");
      const text = bare(["show", `${ref}:${m[1]}`]);
      return ok({
        type: "file",
        size: text.length,
        sha: bare(["rev-parse", `${ref}:${m[1]}`]).trim(),
        content: Buffer.from(text).toString("base64"),
      });
    }
    if (path === "/git/trees" && r.method === "POST") {
      const index = join(stand.root, "apply.index");
      bare(["read-tree", body.base_tree], undefined, index);
      for (const e of body.tree) {
        const sha = bare(["hash-object", "-w", "--stdin"], e.content).trim();
        bare(["update-index", "--add", "--cacheinfo", `${e.mode},${sha},${e.path}`], "", index);
      }
      return ok({ sha: bare(["write-tree"], undefined, index).trim() }, 201);
    }
    if (path === "/git/commits" && r.method === "POST") {
      commits.push(body);
      const parents = (body.parents as string[]).flatMap((p) => ["-p", p]);
      const sha = bare(["commit-tree", body.tree, ...parents], body.message).trim();
      return ok({ sha }, 201);
    }
    if (path === "/git/refs/heads/feature" && r.method === "PATCH") {
      bare(["merge-base", "--is-ancestor", "refs/heads/feature", body.sha]);
      bare(["update-ref", "refs/heads/feature", body.sha]);
      return ok({ object: { sha: body.sha } });
    }
    return undefined;
  }

  // the unproven suggestion's thread is still open, so the new head gets a comment, not an approval
  const body = "> ✅ The two applied fixes hold. The unproven suggestion is still open.";
  const verdict = ark("create_pull_request_review", { pull_number: 7, body });
  const script = [
    ark("select_mode", { mode: "TerraformCodeReview" }),
    verdict,
    // the first call is nudged to account for the scan's findings; the second is submitted
    verdict,
    say("Reviewed."),
  ];
  stand = await startStandIns(BASE, { roles: { dev: "write" }, github, steps: script });
  s = stand;

  const base = stand.inWork("rev-parse", "HEAD");
  stand.inWork("checkout", "-q", "-b", "feature");
  writeFileSync(join(stand.work, "sg.tf"), OPEN_SSH);
  writeFileSync(join(stand.work, "db.tf"), PUBLIC_DB);
  // a change no suggestion touches, so the fixed head still has Terraform to review
  writeFileSync(
    join(stand.work, "outputs.tf"),
    'output "database" {\n  description = "Database address"\n  value       = aws_db_instance.main.address\n}\n',
  );
  stand.inWork("add", "-A");
  stand.inWork("commit", "-q", "-m", "open ssh and the database");
  stand.inWork("push", "-q", "origin", "feature");
  const head = stand.inWork("rev-parse", "HEAD");

  const ssh = lineOf(OPEN_SSH, "cidr_blocks");
  const db = lineOf(PUBLIC_DB, "storage_encrypted");
  review.push(
    comment(11, "sg.tf", [ssh, ssh], '    cidr_blocks = ["10.0.0.0/8"]', true, head),
    comment(
      12,
      "db.tf",
      [db, db + 1],
      PRIVATE_DB.split("\n")
        .slice(db - 1, db + 1)
        .join("\n"),
      true,
      head,
    ),
    comment(13, "sg.tf", [1, 1], 'variable "unproven" {', false, head),
  );

  const repo = {
    full_name: `${OWNER}/${REPO}`,
    owner: { login: OWNER },
    name: REPO,
    default_branch: "main",
  };
  const pr = {
    number: 7,
    node_id: "PR_7",
    state: "open",
    draft: false,
    title: "Open access",
    body: "",
    user: { login: "dev", type: "User" },
    author_association: "MEMBER",
    labels: [],
    html_url: `${stand.url}/${OWNER}/${REPO}/pull/7`,
    head: { ref: "feature", sha: head, repo },
    base: { ref: "main", sha: base, repo },
  };
  stand.pulls.push(pr);

  const run = (
    eventName: string,
    event: Record<string, unknown>,
    env: Record<string, string> = {},
  ) =>
    runAction(stand, {
      eventName,
      event: {
        ...event,
        repository: { ...repo, private: false, visibility: "public" },
        sender: { login: "dev", type: "User" },
      },
      inputs: {
        mode: "terraformcodereview",
        shell: "disabled",
        model: "anthropic/claude-opus",
      },
      env: {
        ANTHROPIC_API_KEY: "sk-ant-standin-000000000000000000000000",
        ANTHROPIC_BASE_URL: `${stand.url}/model`,
        API_URL: `${stand.url}/cloud`,
        ...env,
      },
    });
  const commentRun = (body: string, action = "created") =>
    run("issue_comment", {
      action,
      issue: { number: 7, pull_request: { url: pr.html_url } },
      comment: { id: 555, body, user: { login: "dev" }, author_association: "MEMBER" },
    });

  return { s: stand, pr, head, run, commentRun, replies, resolved, commits };
}

describe.skipIf(!ACTION_E2E)("@arkwarden apply, end to end", () => {
  it("REF-57: commits the two proven suggestions, closes their threads, and the new head is reviewed clean", {
    timeout: 900_000,
  }, async () => {
    const t = await reviewedPullRequest();
    const apply = await t.commentRun("@arkwarden apply");

    expect(apply.code, apply.log).toBe(0);
    expect(t.s.modelRequests).toEqual([]);
    const next = t.s.remoteBranches().get("feature")!;
    // one commit on the reviewed head: the two files are the base's fixed ones again
    expect(t.s.inBare("rev-list", "--parents", "-1", next)).toBe(`${next} ${t.head}`);
    expect(t.s.inBare("diff", "--name-only", t.head, next)).toBe("db.tf\nsg.tf");
    expect(t.s.inBare("diff", "--name-only", "main", next)).toBe("outputs.tf");
    // no author or committer is sent, so GitHub attributes the commit to the token's bot
    expect(t.commits).toHaveLength(1);
    expect(Object.keys(t.commits[0]!).sort()).toEqual(["message", "parents", "tree"]);
    expect(t.commits[0]!.message).toBe(
      `Apply 2 proven review suggestions\n\nEach was proved by ArkWarden's re-scan of ${t.head.slice(0, 7)}; requested by @dev in #7.`,
    );
    const applied = `✅ Applied in \`${next.slice(0, 7)}\`.`;
    expect(t.replies.sort((a, b) => a.id - b.id)).toEqual([
      { id: 11, body: applied },
      { id: 12, body: applied },
    ]);
    expect(t.resolved.sort()).toEqual(["T11", "T12"]);
    expect(t.s.comments.map((c) => c.body).join("\n")).toContain("Committed 2 proven fixes");

    // the new head, as the push's `synchronize` event reviews it
    t.s.inWork("fetch", "-q", "origin", "feature");
    t.s.inWork("reset", "-q", "--hard", next);
    t.pr.head.sha = next;
    const review = await t.run(
      "pull_request",
      { action: "synchronize", number: 7, pull_request: t.pr },
      // what a runner sets for a pull request: the gate reads its settings from this branch
      { GITHUB_BASE_REF: "main", GITHUB_REF: "refs/pull/7/merge" },
    );
    expect(review.code, review.log).toBe(0);
    expect(t.s.reviews, review.log).toHaveLength(1);
    expect(t.s.reviews[0]!.commit_id).toBe(next);
    expect(review.outputs, review.log).toMatch(/findings-new-count<<\S+\n0\n/);
    // `pass` where the pull request sandbox can run `terraform init`; a machine that cannot
    // create that sandbox reports the gate as not verified, never as failed
    expect(review.outputs).toMatch(/findings-gate<<\S+\n(pass|inconclusive)\n/);
  });

  // The shipped workflow starts no run for these (`examples/terraform-code-review-apply.yml`).
  // A workflow without that filter reaches the Action, which must write nothing; it posts no reply.
  it.each([
    ["quoted", "> @arkwarden apply", "created"],
    ["in a backtick block", "```\n@arkwarden apply\n```", "created"],
    ["in a tilde block", "~~~\n@arkwarden apply\n~~~", "created"],
    ["in an indented block", "Do not run:\n\n    @arkwarden apply", "created"],
    ["mid-sentence", "please do not @arkwarden apply yet", "created"],
    ["in an edited comment", "@arkwarden apply", "edited"],
  ])("REF-57: writes nothing for the command %s", { timeout: 600_000 }, async (_, body, action) => {
    const t = await reviewedPullRequest();
    t.s.script([say("Nothing to do.")]);
    const run = await t.commentRun(body, action);

    expect(run.log).not.toContain("» apply:");
    expect(t.s.remoteBranches().get("feature"), run.log).toBe(t.head);
    expect(t.commits).toEqual([]);
    expect(t.replies).toEqual([]);
    expect(t.resolved).toEqual([]);
  });
});
