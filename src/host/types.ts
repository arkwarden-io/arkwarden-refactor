// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Git-host seam: everything the engine needs to know about WHERE it runs (the CI
 * context) and everything it needs to ask of the host it runs against (the client),
 * behind interfaces that GitHub and Azure DevOps both implement: a reader ({@link GitHostClient})
 * and a writer ({@link GitHostWriter}).
 *
 * Phase P1 of `plans/infraweaver-azure-devops-plan` (decision D6, provider layer first), and step A
 * of `plans/refactor-gitlab-bitbucket` (shared seam v2). The write calls of `mcp/pr.ts`,
 * `mcp/labels.ts` and `mcp/checkout.ts` go through the writer; the read calls migrate one family at
 * a time, each with its own diff. GitLab and Bitbucket are recognised (detection and reporting)
 * but have no adapter yet.
 *
 * Conventions that hold for every implementation:
 * - Branch names are bare (`main`, never `refs/heads/main`). The full ref of the checked-out
 *   commit is kept in `CiContext.commit.ref`.
 * - Nothing here carries a credential. A client is built with its token and never exposes it.
 */

export type GitHostKind = "github" | "azure-devops" | "gitlab" | "bitbucket";

/** What started the run, reduced to the cases the engine branches on. */
export type CiEventKind = "pull_request" | "push" | "schedule" | "manual" | "comment" | "other";

export interface CiContext {
  readonly host: GitHostKind;
  /** Web base URL of the host: `https://github.com`, `https://dev.azure.com/<org>`. No trailing slash. */
  readonly serverUrl: string;
  /** REST base URL: `https://api.github.com`, `https://dev.azure.com/<org>`. No trailing slash. */
  readonly apiUrl: string;
  readonly repo: {
    /**
     * Who owns the repository. GitHub: the user or organisation. Azure DevOps: `<org>/<project>`.
     * GitLab: the namespace path, which can nest (`group/sub`), so never split it on `/`.
     * Bitbucket: the workspace slug. Together with `name` this is the human-readable identity;
     * `id` is the stable one.
     */
    readonly owner: string;
    readonly name: string;
    /**
     * Stable identifier that survives a rename and is unique within the host, so anything stored
     * or routed uses it and never `owner`/`name`. Azure DevOps: the repository GUID. GitLab: the
     * numeric `CI_PROJECT_ID`. Bitbucket: the repository UUID. GitHub: not in the environment.
     * Across hosts and instances it is only unique together with `host` and `serverUrl`.
     */
    readonly id: string | undefined;
  };
  readonly run: {
    readonly id: string;
    /** 1 on the first attempt; a re-run raises it (GitHub `GITHUB_RUN_ATTEMPT`, Azure `System.JobAttempt`). */
    readonly attempt: number;
    /** The human-facing run number (GitHub `run_number`, Azure `Build.BuildNumber`). */
    readonly number: string;
    /** Link to the run in the host's UI. */
    readonly url: string;
  };
  readonly commit: {
    /**
     * The commit the job checked out. For a pull request this is the MERGE commit on both
     * hosts, not the head of the source branch: use `pullRequest.headSha` for that.
     */
    readonly sha: string;
    /** Full ref the run was triggered for (`refs/heads/main`, `refs/pull/7/merge`). */
    readonly ref: string;
  };
  readonly event: {
    readonly kind: CiEventKind;
    /** The host's own name for it (`pull_request`, `PullRequest`), for logs and reports. */
    readonly name: string;
  };
  /** Present when the run belongs to a pull request AND the environment says which one. */
  readonly pullRequest:
    | {
        /** `undefined` on a GitHub event whose number lives only in the event payload (a comment event). */
        readonly number: number | undefined;
        readonly baseRef: string;
        readonly headRef: string;
        /** Head of the source branch, when the host exposes it as a variable. */
        readonly headSha: string | undefined;
        /** `undefined` when the environment does not say. */
        readonly isFork: boolean | undefined;
      }
    | undefined;
  readonly actor: string;
  readonly workspace: string;
  readonly tempDir: string;
}

type HostPullRequestState = "open" | "closed" | "merged";

export interface HostPullRequest {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: HostPullRequestState;
  readonly draft: boolean;
  readonly author: string;
  readonly baseRef: string;
  readonly headRef: string;
  readonly headSha: string | undefined;
  /** True when the source branch lives in another repository. */
  readonly isFork: boolean;
  readonly labels: readonly string[];
}

export type HostChangeStatus = "added" | "modified" | "removed" | "renamed";

export interface HostChangedFile {
  /** Repository-relative path, no leading slash. */
  readonly path: string;
  readonly status: HostChangeStatus;
  /** Set for a rename. */
  readonly previousPath: string | undefined;
}

/** What {@link GitHostWriter.createPullRequest} needs. */
export interface NewPullRequest {
  readonly title: string;
  readonly body: string;
  /** Bare name of the source branch, in this repository. */
  readonly head: string;
  /** Bare name of the branch to merge into. */
  readonly base: string;
  readonly draft?: boolean;
  /** Sent with the create call only when `capabilities.prLabelsOnCreate`; otherwise ignored. */
  readonly labels?: readonly string[];
}

export interface HostCreatedPullRequest {
  readonly number: number;
  /** The host's own id for the pull request (GitHub: the database id; Azure DevOps: the number). */
  readonly id: number;
  /** Link to the pull request in the host's UI. */
  readonly url: string;
  readonly title: string;
  readonly head: string;
  /** The commit the branch pointed at when the pull request opened; `undefined` when the host does not say. */
  readonly headSha: string | undefined;
  readonly base: string;
  /** GitHub's GraphQL node id, which Cloud records. `undefined` on hosts without one. */
  readonly nodeId: string | undefined;
}

/** Fields to change; an absent field is left as it is. */
export interface PullRequestUpdate {
  readonly title?: string;
  readonly body?: string;
  readonly state?: "open" | "closed";
  readonly draft?: boolean;
}

/** A line on the new side of the diff. */
export interface HostAnchor {
  readonly path: string;
  readonly line: number;
}

type HostThreadState = "open" | "resolved";

export interface HostComment {
  readonly id: number;
  readonly author: string;
  readonly body: string;
}

export interface HostThread {
  readonly id: number;
  readonly state: HostThreadState;
  /** Absent for a thread on the pull request as a whole. */
  readonly anchor: HostAnchor | undefined;
  readonly comments: readonly HostComment[];
  /** Key-value marks our own threads carry, so a re-run finds them again instead of posting twice. */
  readonly properties: Readonly<Record<string, string>>;
}

export interface NewThread {
  readonly body: string;
  readonly anchor?: HostAnchor;
  /** Hosts without thread properties (GitHub, GitLab) write them as hidden marker lines in the body. */
  readonly properties?: Readonly<Record<string, string>>;
}

type HostStatusState = "pending" | "success" | "failure" | "error";

export interface NewStatus {
  /** Name of the check within ArkWarden, e.g. `policy-gate`. Both hosts show it as `arkwarden/policy-gate`, the name a required-status policy refers to. */
  readonly name: string;
  readonly state: HostStatusState;
  readonly description: string;
  readonly targetUrl?: string;
  /**
   * The commit the verdict was reached on. A host whose status belongs to the pull request and
   * not to a commit (Azure DevOps) attaches it to the iteration for that commit, and throws
   * {@link StaleStatusError} when the pull request has none, so a build that was overtaken by a
   * push cannot speak for the newer code.
   */
  readonly commitSha?: string;
}

export interface HostRepository {
  readonly defaultBranch: string;
  readonly isPrivate: boolean;
}

/**
 * What the host's client can do. A caller checks a capability instead of the host name, so a
 * third host changes one table and not every call site.
 */
export interface HostCapabilities {
  /** Reads and resolves existing review threads. */
  readonly threads: boolean;
  /** Posts a set of inline comments as one review. Azure DevOps cannot: it posts threads one by one. */
  readonly atomicReview: boolean;
  /** Threads carry key-value properties, so idempotency needs no markup in the body. */
  readonly threadProperties: boolean;
  /** Pull requests carry labels, and {@link GitHostWriter.addLabels} works. Bitbucket has none. */
  readonly labels: boolean;
  /** {@link GitHostClient.setThreadResolved} is mapped by this adapter. */
  readonly resolveThreads: boolean;
  /**
   * A status attaches to the commit, so it follows the commit across pull requests. False when the
   * host scopes it to the pull request (Azure DevOps, as this adapter posts it).
   */
  readonly commitStatuses: boolean;
  /** {@link NewPullRequest.labels} is honoured, so labels need no second call. */
  readonly prLabelsOnCreate: boolean;
  /** Longest status description the host accepts, or `undefined` when it documents no limit. */
  readonly statusDescriptionMax: number | undefined;
  /**
   * {@link GitHostWriter.requestReviewers} takes login names (Azure DevOps resolves a unique name,
   * email or descriptor to exactly one identity, and refuses an ambiguous one). When false it takes
   * the host's numeric or GUID identity ids only.
   */
  readonly reviewersByLogin: boolean;
  /**
   * {@link GitHostWriter.fetchPullRequestRefspec} can name the pull request's head commit. When
   * false the host has no such ref (Azure Repos keeps only `refs/pull/<id>/merge`).
   */
  readonly pullRequestHeadRef: boolean;
}

export interface GitHostClient {
  readonly host: GitHostKind;
  readonly capabilities: HostCapabilities;
  getRepository(): Promise<HostRepository>;
  getPullRequest(number: number): Promise<HostPullRequest>;
  /** Files changed by the pull request as of its latest iteration or head commit. */
  listChangedFiles(number: number): Promise<HostChangedFile[]>;
  listThreads(number: number): Promise<HostThread[]>;
  /** Returns the id of the new thread. Throws {@link AnchorNotInDiffError} when the anchor is not part of the change. */
  createThread(number: number, thread: NewThread): Promise<number>;
  replyToThread(number: number, threadId: number, body: string): Promise<void>;
  setThreadResolved(number: number, threadId: number, resolved: boolean): Promise<void>;
  /** Posts a status on the pull request. A branch policy can require it by `name`. */
  setStatus(number: number, status: NewStatus): Promise<void>;
}

/**
 * The write calls the engine makes against a pull request and the repository's git remote.
 * A caller checks `capabilities` first; an adapter throws {@link HostUnsupportedError} only when
 * a caller ignored them.
 */
export interface GitHostWriter {
  readonly host: GitHostKind;
  readonly capabilities: HostCapabilities;
  createPullRequest(pullRequest: NewPullRequest): Promise<HostCreatedPullRequest>;
  /** Returns the number and web link of the updated pull request. */
  updatePullRequest(
    number: number,
    update: PullRequestUpdate,
  ): Promise<{ readonly number: number; readonly url: string }>;
  /**
   * Adds labels that already exist (GitHub) or are created on first use (Azure DevOps). Returns the
   * label names the host reports afterwards, or the ones this call applied when it cannot list them.
   * Needs `capabilities.labels`.
   */
  addLabels(number: number, labels: readonly string[]): Promise<string[]>;
  /** Asks for review. Names are logins when `capabilities.reviewersByLogin`, identity ids otherwise. */
  requestReviewers(number: number, reviewers: readonly string[]): Promise<void>;
  /**
   * The `git fetch` refspec for the pull request's head commit: `+pull/5/head:pr-5` with `into`,
   * the bare source `pull/5/head` without. Needs `capabilities.pullRequestHeadRef`.
   */
  fetchPullRequestRefspec(number: number, into?: string): string;
  /**
   * Remote URL of a repository on this host, for pushing to a fork. No credential in it: git gets
   * that through its askpass helper. `repository` is `owner/name` on GitHub and `project/name` on
   * Azure DevOps.
   */
  pushUrl(repository: string): string;
}

/** Where the engine reports to the CI log. The host decides how a message becomes an annotation. */
export interface CiLog {
  info(message: string): void;
  warning(message: string, at?: { path: string; line?: number }): void;
  error(message: string, at?: { path: string; line?: number }): void;
  /** Mask a value in every later log line. */
  setSecret(value: string): void;
  /** Make a value available to later steps. */
  setOutput(name: string, value: string): void;
  /** Attach a Markdown file to the run's summary page. `path` must be absolute. */
  uploadSummary(path: string): void;
}

export class HostApiError extends Error {
  override readonly name = "HostApiError";
  readonly host: GitHostKind;
  readonly status: number;
  readonly method: string;
  /** Request path without the query string and without any credential. */
  readonly path: string;

  constructor(host: GitHostKind, status: number, method: string, path: string, detail: string) {
    super(`${host} ${method} ${path} failed with ${status}${detail ? `: ${detail}` : ""}`);
    this.host = host;
    this.status = status;
    this.method = method;
    this.path = path;
  }
}

export class AnchorNotInDiffError extends Error {
  override readonly name = "AnchorNotInDiffError";
  readonly anchor: HostAnchor;

  constructor(anchor: HostAnchor) {
    super(`${anchor.path} is not part of this pull request's changes`);
    this.anchor = anchor;
  }
}

/** A status was refused because its commit is no longer one the pull request holds (a newer push replaced it). */
export class StaleStatusError extends Error {
  override readonly name = "StaleStatusError";
  readonly commitSha: string;

  constructor(commitSha: string) {
    super(`pull request has no iteration for commit ${commitSha}: a newer push replaced it`);
    this.commitSha = commitSha;
  }
}

/** The environment lacks variables the host's CI always sets, or describes a setup this seam does not cover. */
export class CiContextError extends Error {
  override readonly name = "CiContextError";
}

/** The host cannot do this, or this adapter does not map it yet. */
export class HostUnsupportedError extends Error {
  override readonly name = "HostUnsupportedError";
  readonly host: GitHostKind;

  constructor(host: GitHostKind, operation: string) {
    super(`${operation} is not supported on ${host}`);
    this.host = host;
  }
}
