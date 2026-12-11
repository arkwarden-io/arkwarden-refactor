// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  AnchorNotInDiffError,
  type GitHostClient,
  type GitHostWriter,
  type HostCapabilities,
  type HostChangedFile,
  type HostChangeStatus,
  type HostCreatedPullRequest,
  type HostPullRequest,
  type HostRepository,
  type HostThread,
  HostUnsupportedError,
  type NewPullRequest,
  type NewStatus,
  type NewThread,
  type PullRequestUpdate,
} from "#app/host/types";
import type { OctokitWithPlugins } from "#app/utils/github/github";
import { gitServerUrl } from "#app/utils/github/serverUrl";

/** GitHub caps a commit status description at 140 characters. */
const DESCRIPTION_LIMIT = 140;

const STATES = {
  pending: "pending",
  success: "success",
  failure: "failure",
  error: "error",
} as const;

/**
 * The GitHub side of {@link GitHostClient} and {@link GitHostWriter}, over the Octokit the Action
 * already builds.
 *
 * It covers what the first Azure DevOps milestone needs on both hosts: repository, pull request,
 * changed files, new comments and statuses. Reading and resolving review threads is NOT mapped
 * yet (`capabilities.threads` is false): the existing GraphQL helpers in `mcp/reviewComments.ts`
 * and `phases/resolveFixedThreads.ts` keep that job until a caller moves onto this seam.
 */
export class GitHubClient implements GitHostClient, GitHostWriter {
  readonly host = "github" as const;
  readonly capabilities: HostCapabilities = {
    threads: false,
    atomicReview: true,
    threadProperties: false,
    labels: true,
    // The GraphQL helpers in `phases/resolveFixedThreads.ts` resolve threads; this adapter does not.
    resolveThreads: false,
    commitStatuses: true,
    // Labels are an issues call, made after the pull request exists.
    prLabelsOnCreate: false,
    statusDescriptionMax: DESCRIPTION_LIMIT,
    reviewersByLogin: true,
    pullRequestHeadRef: true,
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

  async createPullRequest(pullRequest: NewPullRequest): Promise<HostCreatedPullRequest> {
    const { data } = await this.octokit.rest.pulls.create({
      ...this.coords,
      title: pullRequest.title,
      body: pullRequest.body,
      head: pullRequest.head,
      base: pullRequest.base,
      draft: pullRequest.draft ?? false,
    });
    return {
      number: data.number,
      id: data.id,
      url: data.html_url,
      title: data.title,
      head: data.head.ref,
      headSha: typeof data.head.sha === "string" ? data.head.sha : undefined,
      base: data.base.ref,
      nodeId:
        typeof data.node_id === "string" && data.node_id.length > 0 ? data.node_id : undefined,
    };
  }

  async updatePullRequest(
    number: number,
    update: PullRequestUpdate,
  ): Promise<{ readonly number: number; readonly url: string }> {
    const { data } = await this.octokit.rest.pulls.update({
      ...this.coords,
      pull_number: number,
      ...(update.title === undefined ? {} : { title: update.title }),
      ...(update.body === undefined ? {} : { body: update.body }),
      ...(update.state === undefined ? {} : { state: update.state }),
      ...(update.draft === undefined ? {} : { draft: update.draft }),
    });
    return { number: data.number, url: data.html_url };
  }

  async addLabels(number: number, labels: readonly string[]): Promise<string[]> {
    const { data } = await this.octokit.rest.issues.addLabels({
      ...this.coords,
      issue_number: number,
      labels: [...labels],
    });
    return data.map((label) => label.name);
  }

  async requestReviewers(number: number, reviewers: readonly string[]): Promise<void> {
    await this.octokit.rest.pulls.requestReviewers({
      ...this.coords,
      pull_number: number,
      reviewers: [...reviewers],
    });
  }

  fetchPullRequestRefspec(number: number, into?: string): string {
    const source = `pull/${number}/head`;
    return into === undefined ? source : `+${source}:${into}`;
  }

  /** The URL carries no token: git authenticates through GIT_ASKPASS. */
  pushUrl(repository: string): string {
    return `${gitServerUrl()}/${repository}.git`;
  }

  /** A commit status on the head commit, named `arkwarden/<name>`, as a required status check refers to it. */
  async setStatus(number: number, status: NewStatus): Promise<void> {
    // a verdict that names its commit is posted on that commit and never on whatever the head
    // is by now: a push between the verdict and the post must not carry it to unreviewed code
    const sha = status.commitSha ?? (await this.getPullRequest(number)).headSha;
    if (sha === undefined) throw new Error(`pull request ${number} has no head commit`);
    await this.octokit.rest.repos.createCommitStatus({
      ...this.coords,
      sha,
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
