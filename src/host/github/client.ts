// SPDX-License-Identifier: AGPL-3.0-or-later

import { appendMarkers, readMarkers } from "#app/host/markers";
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

/** Pages of review threads to read before giving up (100 per page). */
const MAX_THREAD_PAGES = 50;

/**
 * GraphQL `PullRequestReviewThread` and `PullRequestReviewComment`
 * (docs.github.com/graphql/reference/pulls, read 2026-12-12). `fullDatabaseId` is the REST id of
 * the comment (`databaseId` is deprecated: it cannot hold a 64-bit id), and `viewerDidAuthor` says
 * whether this token's identity wrote it. A thread with more than 100 comments lists its first 100.
 */
const THREADS_QUERY = `
query ($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          path
          line
          diffSide
          subjectType
          comments(first: 100) {
            nodes { fullDatabaseId body viewerDidAuthor author { login } }
          }
        }
      }
    }
  }
}
`;

const RESOLVE_MUTATION = `
mutation ($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } }
}
`;

const UNRESOLVE_MUTATION = `
mutation ($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } }
}
`;

interface ThreadNode {
  id: string;
  isResolved: boolean;
  path: string;
  line: number | null;
  diffSide: "LEFT" | "RIGHT";
  subjectType: "LINE" | "FILE";
  comments: {
    nodes:
      | ({
          /** A `BigInt`, which GraphQL sends as a string. */
          fullDatabaseId: string | null;
          body: string;
          viewerDidAuthor: boolean;
          author: { login: string } | null;
        } | null)[]
      | null;
  } | null;
}

interface ThreadsResponse {
  repository: {
    pullRequest: {
      reviewThreads: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: (ThreadNode | null)[] | null;
      } | null;
    } | null;
  } | null;
}

/**
 * The GitHub side of {@link GitHostClient} and {@link GitHostWriter}, over the Octokit the Action
 * already builds.
 *
 * Identifiers: the seam keys a thread by a number, and GitHub's resolve mutations key it by a
 * GraphQL node id. A thread's id here is the REST id of its FIRST comment (what replying takes),
 * and the client keeps the id-to-node mapping it has seen, reading the threads again when it has
 * not. Threads carry no properties, so they are hidden marker lines, as on GitLab.
 */
export class GitHubClient implements GitHostClient, GitHostWriter {
  readonly host = "github" as const;
  readonly capabilities: HostCapabilities = {
    threads: true,
    atomicReview: true,
    // Review comments carry no properties: our threads are found by a hidden marker line that only
    // a comment this token wrote is trusted for (see `host/markers.ts`).
    threadProperties: false,
    labels: true,
    resolveThreads: true,
    commitStatuses: true,
    // Labels are an issues call, made after the pull request exists.
    prLabelsOnCreate: false,
    statusDescriptionMax: DESCRIPTION_LIMIT,
    reviewersByLogin: true,
    pullRequestHeadRef: true,
  };

  private readonly octokit: OctokitWithPlugins;
  private readonly repo: { owner: string; name: string };
  /** Thread id (its first comment's id) to the GraphQL node id the resolve mutations take. */
  private readonly nodeIdOfThread = new Map<number, string>();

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

  /**
   * GraphQL `PullRequest.reviewThreads`, every page. Conversation comments are not threads on
   * GitHub (they cannot be replied to in place or resolved), so they are not listed.
   */
  async listThreads(number: number): Promise<HostThread[]> {
    const threads: HostThread[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_THREAD_PAGES; page += 1) {
      const response: ThreadsResponse = await this.octokit.graphql<ThreadsResponse>(THREADS_QUERY, {
        owner: this.repo.owner,
        name: this.repo.name,
        number,
        cursor,
      });
      const connection = response.repository?.pullRequest?.reviewThreads;
      for (const node of connection?.nodes ?? []) {
        const thread = node === null ? undefined : this.toThread(node);
        if (thread !== undefined) threads.push(thread);
      }
      if (connection?.pageInfo.hasNextPage !== true) break;
      cursor = connection.pageInfo.endCursor;
    }
    return threads;
  }

  /**
   * An anchored thread is an inline review comment, and its id is that comment's id; an unanchored
   * one is a conversation comment, which GitHub cannot reply to in place or resolve. Properties are
   * written as hidden marker lines at the end of the body.
   */
  async createThread(number: number, thread: NewThread): Promise<number> {
    const body = appendMarkers(thread.body, thread.properties);
    if (thread.anchor === undefined) {
      const { data } = await this.octokit.rest.issues.createComment({
        ...this.coords,
        issue_number: number,
        body,
      });
      return data.id;
    }
    const { anchor } = thread;
    const pr = await this.getPullRequest(number);
    try {
      const { data } = await this.octokit.rest.pulls.createReviewComment({
        ...this.coords,
        pull_number: number,
        body,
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

  /** REST "Create a reply for a review comment", on the thread's first comment. */
  async replyToThread(number: number, threadId: number, body: string): Promise<void> {
    await this.octokit.rest.pulls.createReplyForReviewComment({
      ...this.coords,
      pull_number: number,
      comment_id: threadId,
      body,
    });
  }

  /** GraphQL `resolveReviewThread` / `unresolveReviewThread`, which take the thread's node id. */
  async setThreadResolved(number: number, threadId: number, resolved: boolean): Promise<void> {
    const nodeId = await this.threadNodeId(number, threadId);
    await this.octokit.graphql(resolved ? RESOLVE_MUTATION : UNRESOLVE_MUTATION, {
      threadId: nodeId,
    });
  }

  private toThread(node: ThreadNode): HostThread | undefined {
    const comments = (node.comments?.nodes ?? []).filter((c) => c !== null);
    const first = comments[0];
    const id = first?.fullDatabaseId == null ? Number.NaN : Number(first.fullDatabaseId);
    if (first === undefined || !Number.isSafeInteger(id)) return undefined;
    this.nodeIdOfThread.set(id, node.id);
    return {
      id,
      state: node.isResolved ? "resolved" : "open",
      // A file-level thread, an outdated one (no current `line`) and one on the old side of the
      // diff have no new-side line to name.
      anchor:
        node.subjectType === "LINE" && node.diffSide === "RIGHT" && node.line != null
          ? { path: node.path, line: node.line }
          : undefined,
      comments: comments.map((c) => ({
        id: Number(c.fullDatabaseId),
        author: c.author?.login ?? "",
        body: c.body,
      })),
      // honoured only on a comment this token's identity wrote: a pasted marker gains nothing
      properties: first.viewerDidAuthor ? readMarkers(first.body) : {},
    };
  }

  private async threadNodeId(number: number, threadId: number): Promise<string> {
    if (!this.nodeIdOfThread.has(threadId)) await this.listThreads(number);
    const found = this.nodeIdOfThread.get(threadId);
    if (found === undefined) throw new Error(`pull request ${number} has no thread ${threadId}`);
    return found;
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
