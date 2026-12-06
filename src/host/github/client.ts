// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  AnchorNotInDiffError,
  type GitHostClient,
  type HostCapabilities,
  type HostChangedFile,
  type HostChangeStatus,
  type HostPullRequest,
  type HostRepository,
  type HostThread,
  HostUnsupportedError,
  type NewStatus,
  type NewThread,
} from "#app/host/types";
import type { OctokitWithPlugins } from "#app/utils/github/github";

/** GitHub caps a commit status description at 140 characters. */
const DESCRIPTION_LIMIT = 140;

const STATES = {
  pending: "pending",
  success: "success",
  failure: "failure",
  error: "error",
} as const;

/**
 * The GitHub side of {@link GitHostClient}, over the Octokit the Action already builds.
 *
 * It covers what the first Azure DevOps milestone needs on both hosts: repository, pull request,
 * changed files, new comments and statuses. Reading and resolving review threads is NOT mapped
 * yet (`capabilities.threads` is false): the existing GraphQL helpers in `mcp/reviewComments.ts`
 * and `phases/resolveFixedThreads.ts` keep that job until a caller moves onto this seam.
 */
export class GitHubClient implements GitHostClient {
  readonly host = "github" as const;
  readonly capabilities: HostCapabilities = {
    threads: false,
    atomicReview: true,
    threadProperties: false,
  };

  private readonly octokit: OctokitWithPlugins;
  private readonly repo: { owner: string; name: string };

  constructor(octokit: OctokitWithPlugins, repo: { owner: string; name: string }) {
    this.octokit = octokit;
    this.repo = repo;
  }

  private get coords() {
    return { owner: this.repo.owner, repo: this.repo.name };
  }

  async getRepository(): Promise<HostRepository> {
    const { data } = await this.octokit.rest.repos.get(this.coords);
    return { defaultBranch: data.default_branch, isPrivate: data.private };
  }

  async getPullRequest(number: number): Promise<HostPullRequest> {
    const { data } = await this.octokit.rest.pulls.get({ ...this.coords, pull_number: number });
    return {
      number: data.number,
      title: data.title,
      body: data.body ?? "",
      state: data.merged ? "merged" : data.state === "closed" ? "closed" : "open",
      draft: data.draft === true,
      author: data.user?.login ?? "",
      baseRef: data.base.ref,
      headRef: data.head.ref,
      headSha: data.head.sha,
      isFork: data.head.repo?.full_name !== data.base.repo.full_name,
      labels: data.labels.map((label) => label.name),
    };
  }

  async listChangedFiles(number: number): Promise<HostChangedFile[]> {
    const files = await this.octokit.paginate(this.octokit.rest.pulls.listFiles, {
      ...this.coords,
      pull_number: number,
      per_page: 100,
    });
    return files.map((file) => ({
      path: file.filename,
      status: fileStatus(file.status),
      previousPath: file.previous_filename,
    }));
  }

  listThreads(_number: number): Promise<HostThread[]> {
    return Promise.reject(
      new HostUnsupportedError("github", "listing review threads (not mapped yet)"),
    );
  }

  /** An anchored thread is an inline review comment; an unanchored one is a conversation comment. */
  async createThread(number: number, thread: NewThread): Promise<number> {
    if (thread.anchor === undefined) {
      const { data } = await this.octokit.rest.issues.createComment({
        ...this.coords,
        issue_number: number,
        body: thread.body,
      });
      return data.id;
    }
    const { anchor } = thread;
    const pr = await this.getPullRequest(number);
    try {
      const { data } = await this.octokit.rest.pulls.createReviewComment({
        ...this.coords,
        pull_number: number,
        body: thread.body,
        commit_id: pr.headSha ?? "",
        path: anchor.path,
        line: anchor.line,
        side: "RIGHT",
      });
      return data.id;
    } catch (error) {
      // GitHub answers 422 when the line is not part of the diff.
      if (
        typeof error === "object" &&
        error !== null &&
        "status" in error &&
        error.status === 422
      ) {
        throw new AnchorNotInDiffError(anchor);
      }
      throw error;
    }
  }

  replyToThread(_number: number, _threadId: number, _body: string): Promise<void> {
    return Promise.reject(
      new HostUnsupportedError("github", "replying to a review thread (not mapped yet)"),
    );
  }

  setThreadResolved(_number: number, _threadId: number, _resolved: boolean): Promise<void> {
    return Promise.reject(
      new HostUnsupportedError("github", "resolving a review thread (not mapped yet)"),
    );
  }

  /** A commit status on the head commit, named `arkwarden/<name>`, as a required status check refers to it. */
  async setStatus(number: number, status: NewStatus): Promise<void> {
    const pr = await this.getPullRequest(number);
    if (pr.headSha === undefined) throw new Error(`pull request ${number} has no head commit`);
    await this.octokit.rest.repos.createCommitStatus({
      ...this.coords,
      sha: pr.headSha,
      state: STATES[status.state],
      context: `arkwarden/${status.name}`,
      description: status.description.slice(0, DESCRIPTION_LIMIT),
      ...(status.targetUrl === undefined ? {} : { target_url: status.targetUrl }),
    });
  }
}

function fileStatus(status: string): HostChangeStatus {
  if (status === "added" || status === "copied") return "added";
  if (status === "removed") return "removed";
  if (status === "renamed") return "renamed";
  return "modified";
}
