/**
 * `@arkwarden apply` — commit a review's proven suggestions to the PR branch.
 *
 * Deterministic: no model runs, and the PR's code is never checked out or
 * executed. Each file is read at the PR head through the API, the suggestions
 * the review proved are applied, and one commit is written with the Git Data
 * API, moving the branch only if it still points at the head the proofs saw.
 *
 * Refused, with a reply saying why, when:
 *   - the commenter cannot push to the repository (checked with the API, not
 *     read from the comment),
 *   - the PR comes from a fork: its branch is not this repository's to write,
 *   - the PR's branch is the default branch (or that cannot be told) without `push: enabled`,
 *   - the PR is closed.
 * A suggestion is applied only to a file the pull request itself changes, that lies inside the
 * run's allowed paths (Terraform sources by default) and outside its protected ones (see
 * `applyPathRefusal`); the file list is read from the API, never from the comment.
 */
import { errorMessage } from "@arkwarden/core/errors";
import type { Octokit } from "@octokit/rest";
import { PRODUCT_NAME } from "#app/brand";
import type { PushPermission } from "#app/external";
import { mayNotWriteBranch } from "#app/mcp/git";
import { DEFAULT_ALLOWED_PATHS, VENDORED_MODULE_PATHS } from "#app/mcp/guardrails/paths";
import { listOpenArkwardenThreads, RESOLVE_REVIEW_THREAD_MUTATION } from "#app/mcp/reviewComments";
import {
  type ApplyEdit,
  applyEdits,
  planApply,
  type SkippedSuggestion,
} from "#app/phases/applyPlan";
import { log } from "#app/utils/cli";
import type { PrCommentRunContext } from "#app/utils/github/prCommentEvent";
import { hasWriteRole } from "#app/utils/github/repositoryRole";
import { count } from "#app/utils/prose";

const MAX_EDITS = 50;

export type ApplyOutcome =
  | { kind: "refused"; reason: string }
  /** an API call failed: the job fails, so the author sees it on the check */
  | { kind: "failed"; reason: string }
  | { kind: "nothing"; skipped: SkippedSuggestion[] }
  | { kind: "moved" }
  | {
      kind: "applied";
      sha: string;
      edits: ApplyEdit[];
      /** threads of applied suggestions actually resolved */
      resolved: number;
      skipped: SkippedSuggestion[];
    };

interface Repo {
  octokit: Octokit;
  owner: string;
  name: string;
  /** the run's `allowed_paths` and `protected_paths`; unset allows Terraform sources only */
  allowedPaths?: readonly string[] | undefined;
  protectedPaths?: readonly string[] | undefined;
  /** the run's `push` input; unset is `restricted` */
  push?: PushPermission | undefined;
}

export async function runApplyCommand(
  repo: Repo,
  comment: PrCommentRunContext,
): Promise<ApplyOutcome> {
  const outcome = await apply(repo, comment).catch((error): ApplyOutcome => {
    log.warning(`» apply: failed — ${errorMessage(error)}`);
    return { kind: "failed", reason: errorMessage(error) };
  });
  await report(repo, comment, outcome);
  return outcome;
}

async function canPush(repo: Repo, username: string): Promise<boolean> {
  try {
    const { data } = await repo.octokit.rest.repos.getCollaboratorPermissionLevel({
      owner: repo.owner,
      repo: repo.name,
      username,
    });
    return hasWriteRole(data);
  } catch {
    return false;
  }
}

async function apply(repo: Repo, comment: PrCommentRunContext): Promise<ApplyOutcome> {
  const { octokit, owner, name } = repo;
  if (!(await canPush(repo, comment.author))) {
    return { kind: "refused", reason: `@${comment.author} cannot push to this repository` };
  }
  const { data: pr } = await octokit.rest.pulls.get({
    owner,
    repo: name,
    pull_number: comment.number,
  });
  if (pr.state !== "open") return { kind: "refused", reason: "the pull request is not open" };
  if (pr.head.repo?.full_name !== pr.base.repo.full_name) {
    return {
      kind: "refused",
      reason:
        "the pull request comes from a fork, whose branch this repository cannot write — use **Commit suggestion** on each proven suggestion instead",
    };
  }
  const defaultBranch = pr.base.repo.default_branch;
  if (!defaultBranch) {
    return { kind: "refused", reason: "the repository's default branch could not be read" };
  }
  if (mayNotWriteBranch(repo.push, pr.head.ref, defaultBranch)) {
    return {
      kind: "refused",
      reason:
        "this pull request's branch is the default branch, which `@arkwarden apply` writes only under `push: enabled` — use **Commit suggestion** on each proven suggestion instead (it commits as you; a protected branch may refuse it)",
    };
  }
  const headSha = pr.head.sha;

  const [comments, threads, files] = await Promise.all([
    octokit.paginate(octokit.rest.pulls.listReviewComments, {
      owner,
      repo: name,
      pull_number: comment.number,
      per_page: 100,
    }),
    listOpenArkwardenThreads({ octokit, owner, name, pullNumber: comment.number }),
    // the pull request's own files: an apply never writes a file it does not change. A list
    // that cannot be read fails the apply (nothing is written) rather than skipping the check.
    octokit.paginate(octokit.rest.pulls.listFiles, {
      owner,
      repo: name,
      pull_number: comment.number,
      per_page: 100,
    }),
  ]);
  const threadOf = new Map(
    threads.flatMap((t) => (t.rootCommentId && t.id ? [[t.rootCommentId, t.id] as const] : [])),
  );
  const { edits, skipped } = planApply({
    comments: comments.map((c) => ({
      id: c.id,
      path: c.path,
      body: c.body,
      user: c.user ? { login: c.user.login, type: c.user.type } : null,
      in_reply_to_id: c.in_reply_to_id,
      original_commit_id: c.original_commit_id,
      side: c.side,
      original_line: c.original_line,
      original_start_line: c.original_start_line,
    })),
    openRoots: new Set(threadOf.keys()),
    headSha,
    scope: {
      changedFiles: new Set(files.filter((f) => f.status !== "removed").map((f) => f.filename)),
      allowed: repo.allowedPaths?.length ? repo.allowedPaths : DEFAULT_ALLOWED_PATHS,
      // the deny lists the push path enforces: protected_paths and fetched module code
      protectedPaths: [...(repo.protectedPaths ?? []), ...VENDORED_MODULE_PATHS],
    },
  });
  if (edits.length === 0) return { kind: "nothing", skipped };
  const batch = edits.slice(0, MAX_EDITS);

  // one commit, built on the head's own tree: only the edited files change
  const { data: head } = await octokit.rest.git.getCommit({
    owner,
    repo: name,
    commit_sha: headSha,
  });
  const modes = await fileModes(repo, head.tree.sha);
  const byPath = Map.groupBy(batch, (e) => e.path);
  const tree = [];
  for (const [path, fileEdits] of byPath) {
    const { data } = await octokit.rest.repos.getContent({ owner, repo: name, path, ref: headSha });
    if (Array.isArray(data) || data.type !== "file" || !("content" in data)) {
      throw new Error(`${path} is not a file at ${headSha.slice(0, 7)}`);
    }
    // the contents API answers an empty body for a file over 1 MB; the blob
    // API serves those, so a large file is not read as "past the end".
    let base64 = data.content;
    if (!base64 && data.size > 0) {
      const { data: blob } = await octokit.rest.git.getBlob({
        owner,
        repo: name,
        file_sha: data.sha,
      });
      base64 = blob.content;
    }
    const text = Buffer.from(base64, "base64").toString("utf-8");
    tree.push({
      path,
      mode: modes.get(path) ?? ("100644" as const),
      type: "blob" as const,
      content: applyEdits(text, fileEdits),
    });
  }
  const { data: newTree } = await octokit.rest.git.createTree({
    owner,
    repo: name,
    base_tree: head.tree.sha,
    tree,
  });
  const { data: commit } = await octokit.rest.git.createCommit({
    owner,
    repo: name,
    tree: newTree.sha,
    parents: [headSha],
    message:
      `Apply ${count(batch.length, "proven review suggestion")}\n\n` +
      `Each was proved by ${PRODUCT_NAME}'s re-scan of ${headSha.slice(0, 7)}; ` +
      `requested by @${comment.author} in #${comment.number}.`,
  });
  try {
    // no force: if the branch moved since the review, the proofs are stale
    await octokit.rest.git.updateRef({
      owner,
      repo: name,
      ref: `heads/${pr.head.ref}`,
      sha: commit.sha,
      force: false,
    });
  } catch (error) {
    if ((error as { status?: number }).status === 422) return { kind: "moved" };
    throw error;
  }
  const resolved = await closeAppliedThreads(repo, comment.number, batch, threadOf, commit.sha);
  const deferred = edits.slice(MAX_EDITS).map((e) => ({
    commentId: e.commentId,
    path: e.path,
    reason: `more than ${MAX_EDITS} suggestions — apply again for the rest`,
  }));
  return {
    kind: "applied",
    sha: commit.sha,
    edits: batch,
    resolved,
    skipped: [...skipped, ...deferred],
  };
}

/** The mode of each blob in a tree, so an edited file keeps it. */
async function fileModes(repo: Repo, treeSha: string): Promise<Map<string, "100644" | "100755">> {
  const { data } = await repo.octokit.rest.git.getTree({
    owner: repo.owner,
    repo: repo.name,
    tree_sha: treeSha,
    recursive: "true",
  });
  const modes = new Map<string, "100644" | "100755">();
  for (const entry of data.tree) {
    if (
      entry.type === "blob" &&
      entry.path &&
      (entry.mode === "100644" || entry.mode === "100755")
    ) {
      modes.set(entry.path, entry.mode);
    }
  }
  return modes;
}

async function closeAppliedThreads(
  repo: Repo,
  pullNumber: number,
  edits: readonly ApplyEdit[],
  threadOf: ReadonlyMap<number, string>,
  sha: string,
): Promise<number> {
  let resolved = 0;
  for (const e of edits) {
    await repo.octokit.rest.pulls
      .createReplyForReviewComment({
        owner: repo.owner,
        repo: repo.name,
        pull_number: pullNumber,
        comment_id: e.commentId,
        body: `✅ Applied in \`${sha.slice(0, 7)}\`.`,
      })
      .catch((error) => log.warning(`» apply: could not reply — ${errorMessage(error)}`));
    const threadId = threadOf.get(e.commentId);
    if (!threadId) continue;
    try {
      await repo.octokit.graphql(RESOLVE_REVIEW_THREAD_MUTATION, { threadId });
      resolved += 1;
    } catch (error) {
      log.warning(`» apply: could not resolve a thread — ${errorMessage(error)}`);
    }
  }
  return resolved;
}

function skippedList(skipped: readonly SkippedSuggestion[]): string {
  if (skipped.length === 0) return "";
  return (
    `\n\n<details><summary>Not applied (${skipped.length})</summary>\n\n` +
    skipped.map((s) => `- \`${s.path}\` — ${s.reason}`).join("\n") +
    "\n\n</details>"
  );
}

function message(outcome: ApplyOutcome): string {
  switch (outcome.kind) {
    case "refused":
      return `Not applied: ${outcome.reason}.`;
    case "failed":
      return `Not applied: the commit could not be written (${outcome.reason}). Nothing on the branch changed.`;
    case "moved":
      return "Not applied: the branch moved while the fixes were being committed. The next review re-proves the suggestions; apply again after it.";
    case "nothing":
      return `No proven suggestion is waiting to be applied on this pull request's current commit.${skippedList(outcome.skipped)}`;
    case "applied": {
      const n = outcome.edits.length;
      return (
        `Committed ${n} proven fix${n === 1 ? "" : "es"} in ${outcome.sha.slice(0, 7)}` +
        (outcome.resolved === n
          ? ` and resolved ${n === 1 ? "its thread" : "their threads"}. `
          : `; ${outcome.resolved} of ${n} threads could be resolved. `) +
        "The review runs again on the new commit. With the default `GITHUB_TOKEN`, GitHub may hold that run for approval (Actions tab) or not start it at all — then approve it, or push any change." +
        skippedList(outcome.skipped)
      );
    }
  }
}

async function report(
  repo: Repo,
  comment: PrCommentRunContext,
  outcome: ApplyOutcome,
): Promise<void> {
  const { octokit, owner, name } = repo;
  await octokit.rest.issues
    .createComment({ owner, repo: name, issue_number: comment.number, body: message(outcome) })
    .catch((error) => log.warning(`» apply: could not reply — ${errorMessage(error)}`));
  await octokit.rest.reactions
    .createForIssueComment({
      owner,
      repo: name,
      comment_id: comment.commentId,
      content: outcome.kind === "applied" ? "rocket" : "confused",
    })
    .catch(() => {});
  log.info(`» apply: ${outcome.kind}`);
}
