// SPDX-License-Identifier: AGPL-3.0-or-later

import { branchName } from "#app/host/env";
import { MAX_RETRIES, retryWaitMs } from "#app/host/retry";
import {
  AnchorNotInDiffError,
  type GitHostClient,
  type GitHostWriter,
  type HostAnchor,
  HostApiError,
  type HostCapabilities,
  type HostChangedFile,
  type HostChangeStatus,
  type HostComment,
  type HostCreatedPullRequest,
  type HostPullRequest,
  type HostRepository,
  type HostThread,
  HostUnsupportedError,
  type NewPullRequest,
  type NewStatus,
  type NewThread,
  type PullRequestUpdate,
  StaleStatusError,
} from "#app/host/types";

/**
 * Azure DevOps Services REST client for the calls a pull request review needs.
 *
 * API version 7.1 throughout. Each method cites its reference page (learn.microsoft.com/rest/api/
 * azure/devops/git/<page>, read 2026-12-06). The read calls, threads (create, reply, resolve) and
 * statuses were exercised against a live organisation on 2026-12-12, and `client.test.ts` replays
 * those responses, scrubbed.
 */

const API_VERSION = "7.1";

/** Longest pull request status description the service accepts. */
const STATUS_DESCRIPTION_MAX = 2048;

/** Collection hosts a token may be sent to. A client built for any other host refuses to start. */
const ALLOWED_HOST = /^(dev\.azure\.com|[a-z0-9-]+\.visualstudio\.com)$/i;

/** Pages of changes to read before giving up (2000 per page, so 100 000 files). */
const MAX_CHANGE_PAGES = 50;
const CHANGES_PAGE_SIZE = 2000;

// CommentThreadStatus and CommentType as numbers, the form the "Pull Request Threads - Create"
// sample sends (`"status": 1`, `"commentType": 1`); responses come back as the names.
const THREAD_ACTIVE = 1;
const THREAD_FIXED = 2;
const COMMENT_TEXT = 1;

type AzureDevOpsAuth =
  /** `System.AccessToken` or an Entra access token. */
  | { readonly type: "bearer"; readonly token: string }
  /** A personal access token. Sent as Basic with an empty user name. */
  | { readonly type: "pat"; readonly token: string };

export interface AzureDevOpsClientOptions {
  /** `https://dev.azure.com/<org>` or `https://<org>.visualstudio.com`, from `CiContext.apiUrl`. */
  readonly baseUrl: string;
  /** Project name or id. */
  readonly project: string;
  /** Repository GUID or name (`Build.Repository.ID` is preferred: it survives a rename). */
  readonly repositoryId: string;
  readonly auth: AzureDevOpsAuth;
  /** Injected for tests. */
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /** Injected for tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

interface Json {
  [key: string]: unknown;
}

export class AzureDevOpsClient implements GitHostClient, GitHostWriter {
  readonly host = "azure-devops" as const;
  readonly capabilities: HostCapabilities = {
    threads: true,
    atomicReview: false,
    threadProperties: true,
    // Pull Request Labels - Create.
    labels: true,
    resolveThreads: true,
    // `setStatus` posts a pull request status, not a commit status.
    commitStatuses: false,
    // Pull Requests - Create takes `labels`, so a new pull request needs no second call.
    prLabelsOnCreate: true,
    // Undocumented, but the service answers a longer one with a 400 ("must be between 0 and 2048
    // characters").
    statusDescriptionMax: STATUS_DESCRIPTION_MAX,
    // An identity id, or a unique name, email or descriptor resolved with Identities - Read
    // Identities.
    reviewersByLogin: true,
    // A pull request has `refs/pull/<id>/merge` and no head ref: Refs - List with `pull/` returns
    // only the merge refs.
    pullRequestHeadRef: false,
  };

  private readonly options: AzureDevOpsClientOptions;
  private readonly base: string;
  /** The organisation's identity service, `https://vssps.dev.azure.com/<org>`, where reviewers are resolved. */
  private readonly identityBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly authorization: string;
  private readonly timeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly changesCache = new Map<number, Promise<LatestChanges>>();

  constructor(options: AzureDevOpsClientOptions) {
    this.options = options;
    const url = new URL(options.baseUrl);
    if (url.protocol !== "https:" || !ALLOWED_HOST.test(url.hostname)) {
      throw new Error(`refusing to send an Azure DevOps credential to ${url.origin}`);
    }
    if (options.auth.token === "") throw new Error("the Azure DevOps token is empty");
    this.base = url.origin + url.pathname.replace(/\/+$/, "");
    this.identityBase = `https://vssps.dev.azure.com/${encodeURIComponent(organisationOf(url))}`;
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
    this.authorization =
      options.auth.type === "bearer"
        ? `Bearer ${options.auth.token}`
        : `Basic ${Buffer.from(`:${options.auth.token}`).toString("base64")}`;
  }

  /** Repositories - Get Repository. */
  async getRepository(): Promise<HostRepository> {
    const repo = await this.get(this.repoPath(""));
    return {
      defaultBranch: branchName(str(repo.defaultBranch)),
      // The project's visibility: an organisation that already allowed public projects may still
      // have them. One the response does not state is not taken for private.
      isPrivate: ["private", "organization"].includes(str(rec(repo.project).visibility)),
    };
  }

  /** Pull Requests - Get Pull Request. */
  async getPullRequest(number: number): Promise<HostPullRequest> {
    const pr = await this.get(this.repoPath(`/pullRequests/${id(number)}`));
    const status = str(pr.status);
    return {
      number: Number(pr.pullRequestId ?? number),
      title: str(pr.title),
      body: str(pr.description),
      // PullRequestStatus: active | abandoned | completed. Completed means merged.
      state: status === "completed" ? "merged" : status === "abandoned" ? "closed" : "open",
      draft: pr.isDraft === true,
      author: str(rec(pr.createdBy).uniqueName) || str(rec(pr.createdBy).displayName),
      baseRef: branchName(str(pr.targetRefName)),
      headRef: branchName(str(pr.sourceRefName)),
      headSha: optStr(rec(pr.lastMergeSourceCommit).commitId),
      // `forkSource` is present only when the source branch is in another repository.
      isFork: pr.forkSource !== undefined && pr.forkSource !== null,
      labels: arr(pr.labels)
        .map((label) => str(rec(label).name))
        .filter((name) => name !== ""),
    };
  }

  /**
   * Pull Request Iterations - List, then Pull Request Iteration Changes - Get on the latest
   * iteration, paged with `$top`/`$skip` until `nextSkip` is 0.
   */
  async listChangedFiles(number: number): Promise<HostChangedFile[]> {
    const { entries } = await this.latestChanges(number);
    const files: HostChangedFile[] = [];
    for (const entry of entries) {
      if (entry.path !== undefined) {
        files.push({ path: entry.path, status: entry.status, previousPath: entry.previousPath });
      }
    }
    return files;
  }

  /** Pull Request Threads - List. */
  async listThreads(number: number): Promise<HostThread[]> {
    const body = await this.get(this.repoPath(`/pullRequests/${id(number)}/threads`));
    const threads: HostThread[] = [];
    for (const raw of arr(body.value)) {
      const thread = rec(raw);
      if (thread.isDeleted === true) continue;
      const comments: HostComment[] = [];
      for (const rawComment of arr(thread.comments)) {
        const comment = rec(rawComment);
        // System comments (a vote, a push) are not part of a conversation.
        if (comment.isDeleted === true || comment.commentType === "system") continue;
        comments.push({
          id: Number(comment.id),
          author: str(rec(comment.author).uniqueName) || str(rec(comment.author).displayName),
          body: str(comment.content),
        });
      }
      if (comments.length === 0) continue;
      threads.push({
        id: Number(thread.id),
        state: openStatus(thread.status) ? "open" : "resolved",
        anchor: anchorOf(rec(thread.threadContext)),
        comments,
        properties: unwrapProperties(rec(thread.properties)),
      });
    }
    return threads;
  }

  /**
   * Pull Request Threads - Create. A thread on a file also needs the iteration and the file's
   * `changeTrackingId` ("must be set for pull requests with iteration support"), both read
   * from the latest iteration's changes.
   */
  async createThread(number: number, thread: NewThread): Promise<number> {
    const payload: Json = {
      comments: [{ parentCommentId: 0, content: thread.body, commentType: COMMENT_TEXT }],
      status: THREAD_ACTIVE,
    };
    if (thread.properties !== undefined && Object.keys(thread.properties).length > 0) {
      payload.properties = wrapProperties(thread.properties);
    }
    if (thread.anchor !== undefined) {
      const { iterationId, entries } = await this.latestChanges(number);
      const entry = entries.find((e) => e.path === thread.anchor?.path);
      if (entry === undefined || entry.changeTrackingId === undefined) {
        throw new AnchorNotInDiffError(thread.anchor);
      }
      const { line } = thread.anchor;
      payload.threadContext = {
        filePath: `/${thread.anchor.path}`,
        rightFileStart: { line, offset: 1 },
        rightFileEnd: { line, offset: 1 },
      };
      payload.pullRequestThreadContext = {
        changeTrackingId: entry.changeTrackingId,
        // Equal iterations compare the file against the common commit of source and target.
        iterationContext: {
          firstComparingIteration: iterationId,
          secondComparingIteration: iterationId,
        },
      };
    }
    const created = await this.send(
      "POST",
      this.repoPath(`/pullRequests/${id(number)}/threads`),
      payload,
    );
    return Number(created.id);
  }

  /** Pull Request Thread Comments - Create. `parentCommentId` 1 is the thread's first comment. */
  async replyToThread(number: number, threadId: number, body: string): Promise<void> {
    await this.send(
      "POST",
      this.repoPath(`/pullRequests/${id(number)}/threads/${id(threadId)}/comments`),
      { content: body, parentCommentId: 1, commentType: COMMENT_TEXT },
    );
  }

  /** Pull Request Threads - Update: PATCH the thread's `status` (`fixed` resolves, `active` reopens). */
  async setThreadResolved(number: number, threadId: number, resolved: boolean): Promise<void> {
    await this.send("PATCH", this.repoPath(`/pullRequests/${id(number)}/threads/${id(threadId)}`), {
      status: resolved ? THREAD_FIXED : THREAD_ACTIVE,
    });
  }

  /**
   * Pull Request Statuses - Create. A branch policy ("Status checks") names the status as
   * `<genre>/<name>`. With `commitSha` the status goes on the iteration whose source commit that
   * is ("Customize and extend pull request workflows with pull request status": a status on an
   * iteration applies only to the code that was evaluated), and a commit the pull request no
   * longer has throws {@link StaleStatusError}. Without it the status is the pull request's own.
   */
  async setStatus(number: number, status: NewStatus): Promise<void> {
    const payload: Json = {
      state: STATUS_STATES[status.state],
      description: status.description.slice(0, STATUS_DESCRIPTION_MAX),
      context: { name: status.name, genre: STATUS_GENRE },
    };
    if (status.targetUrl !== undefined) payload.targetUrl = status.targetUrl;
    if (status.commitSha !== undefined) {
      payload.iterationId = await this.iterationOfCommit(number, status.commitSha);
    }
    await this.send("POST", this.repoPath(`/pullRequests/${id(number)}/statuses`), payload);
  }

  // The four writer methods below (create and update a pull request, labels, reviewers) are built
  // from the reference pages and their samples; none has run against a live organisation yet.

  /**
   * Pull Requests - Create. `labels` ride along (`[{ name }]`), so no second call. The web link is
   * built from the response, which carries the repository and project names; the `url` it also
   * returns is the REST one.
   */
  async createPullRequest(pullRequest: NewPullRequest): Promise<HostCreatedPullRequest> {
    const payload: Json = {
      sourceRefName: `refs/heads/${pullRequest.head}`,
      targetRefName: `refs/heads/${pullRequest.base}`,
      title: pullRequest.title,
      description: pullRequest.body,
      isDraft: pullRequest.draft ?? false,
    };
    if (pullRequest.labels !== undefined && pullRequest.labels.length > 0) {
      payload.labels = pullRequest.labels.map((name) => ({ name }));
    }
    const created = await this.send("POST", this.repoPath("/pullrequests"), payload);
    const number = Number(created.pullRequestId);
    return {
      number,
      id: number,
      url: this.webUrl(number, rec(created.repository)),
      title: str(created.title) || pullRequest.title,
      head: branchName(str(created.sourceRefName)) || pullRequest.head,
      base: branchName(str(created.targetRefName)) || pullRequest.base,
      headSha: optStr(rec(created.lastMergeSourceCommit).commitId),
      nodeId: undefined,
    };
  }

  /**
   * Pull Requests - Update. `closed` is `abandoned` and `open` is `active`, which also reopens an
   * abandoned pull request; a completed (merged) one cannot be reopened and the host says so.
   */
  async updatePullRequest(
    number: number,
    update: PullRequestUpdate,
  ): Promise<{ readonly number: number; readonly url: string }> {
    const payload: Json = {};
    if (update.title !== undefined) payload.title = update.title;
    if (update.body !== undefined) payload.description = update.body;
    if (update.state !== undefined)
      payload.status = update.state === "closed" ? "abandoned" : "active";
    if (update.draft !== undefined) payload.isDraft = update.draft;
    const updated = await this.send("PATCH", this.repoPath(`/pullRequests/${id(number)}`), payload);
    return { number, url: this.webUrl(number, rec(updated.repository)) };
  }

  /**
   * Pull Request Labels - Create, one call per label (it takes a single `name` and creates the tag
   * if it does not exist). The response names the tag, so the result is the labels this call
   * applied: the list endpoint is not read.
   */
  async addLabels(number: number, labels: readonly string[]): Promise<string[]> {
    const applied: string[] = [];
    for (const name of labels) {
      const tag = await this.send("POST", this.repoPath(`/pullRequests/${id(number)}/labels`), {
        name,
      });
      applied.push(str(tag.name) || name);
    }
    return applied;
  }

  /**
   * Pull Request Reviewers - Create Pull Request Reviewers: the body is a list of identities, each
   * addressed by id (a GUID). A reviewer given any other way (a unique name, an email, an identity
   * descriptor) is resolved first with Identities - Read Identities, and must match exactly one
   * active identity: none or several is refused before anything is posted, rather than guessing
   * who was meant.
   */
  async requestReviewers(number: number, reviewers: readonly string[]): Promise<void> {
    const path = this.repoPath(`/pullRequests/${id(number)}/reviewers`);
    if (reviewers.length === 0) return;
    const ids: string[] = [];
    for (const reviewer of reviewers) {
      ids.push(GUID.test(reviewer) ? reviewer : await this.resolveIdentity(reviewer));
    }
    await this.send(
      "POST",
      path,
      ids.map((reviewer) => ({ id: reviewer })),
    );
  }

  /**
   * Identities - Read Identities on the organisation's identity service. A descriptor
   * (`<type>;<identifier>`) is looked up as one; any other value with `searchFilter=General`
   * (display name, account name or unique name).
   */
  private async resolveIdentity(reviewer: string): Promise<string> {
    const value = reviewer.trim();
    if (value === "") throw new Error("an empty reviewer cannot be resolved");
    const query: Record<string, string> = value.includes(";")
      ? { descriptors: value, queryMembership: "None" }
      : { searchFilter: "General", filterValue: value, queryMembership: "None" };
    const body = await this.request(
      "GET",
      "/_apis/identities",
      query,
      undefined,
      this.identityBase,
    );
    const matches = arr(body.value)
      .map(rec)
      .filter((identity) => identity.isActive !== false && GUID.test(str(identity.id)));
    const only = matches.length === 1 ? matches[0] : undefined;
    if (only === undefined) {
      throw new Error(
        `reviewer "${value}" matches ${matches.length} active Azure DevOps identities; name exactly one (an identity id, unique name or descriptor)`,
      );
    }
    return str(only.id);
  }

  fetchPullRequestRefspec(_number: number, _into?: string): string {
    throw new HostUnsupportedError(
      "azure-devops",
      "fetching a pull request head ref (Azure Repos has only refs/pull/<id>/merge)",
    );
  }

  /** `repository` is `<project>/<name>`; the URL is the one Azure Repos shows for cloning over HTTPS. */
  pushUrl(repository: string): string {
    const parts = repository.split("/");
    const [project, name] = parts;
    if (parts.length !== 2 || !project || !name) {
      throw new Error(`not an Azure DevOps repository (expected <project>/<name>): ${repository}`);
    }
    return `${this.base}/${encodeURIComponent(project)}/_git/${encodeURIComponent(name)}`;
  }

  /** The pull request's page, from the repository object a response carries (names, not ids, when it has them). */
  private webUrl(number: number, repository: Json): string {
    const project = str(rec(repository.project).name) || this.options.project;
    const name = str(repository.name) || this.options.repositoryId;
    return `${this.base}/${encodeURIComponent(project)}/_git/${encodeURIComponent(name)}/pullrequest/${number}`;
  }

  private repoPath(suffix: string): string {
    const { project, repositoryId } = this.options;
    return `/${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repositoryId)}${suffix}`;
  }

  /** One read of the latest iteration's change list per pull request per client. */
  /** Pull Request Iterations - List: the newest iteration whose source commit is `sha`. */
  private async iterationOfCommit(number: number, sha: string): Promise<number> {
    const body = await this.get(this.repoPath(`/pullRequests/${id(number)}/iterations`));
    const wanted = sha.toLowerCase();
    const ids = arr(body.value)
      .filter((it) => str(rec(rec(it).sourceRefCommit).commitId).toLowerCase() === wanted)
      .map((it) => Number(rec(it).id))
      .filter((n) => Number.isInteger(n) && n >= 1);
    if (ids.length === 0) throw new StaleStatusError(sha);
    return Math.max(...ids);
  }

  private latestChanges(number: number): Promise<LatestChanges> {
    const cached = this.changesCache.get(number);
    if (cached !== undefined) return cached;
    const pending = this.readLatestChanges(number);
    this.changesCache.set(number, pending);
    // A failed read must not be remembered.
    pending.catch(() => this.changesCache.delete(number));
    return pending;
  }

  private async readLatestChanges(number: number): Promise<LatestChanges> {
    const iterations = await this.get(this.repoPath(`/pullRequests/${id(number)}/iterations`));
    const ids = arr(iterations.value).map((it) => Number(rec(it).id));
    const iterationId = Math.max(0, ...ids.filter(Number.isFinite));
    if (iterationId < 1) return { iterationId: 0, entries: [] };

    const entries: ChangeEntry[] = [];
    let skip = 0;
    for (let page = 0; page < MAX_CHANGE_PAGES; page++) {
      const body = await this.get(
        this.repoPath(`/pullRequests/${id(number)}/iterations/${iterationId}/changes`),
        { $top: String(CHANGES_PAGE_SIZE), $skip: String(skip) },
      );
      for (const raw of arr(body.changeEntries)) {
        const change = rec(raw);
        const item = rec(change.item);
        if (item.isFolder === true) continue;
        const path = optStr(item.path);
        entries.push({
          path: path === undefined ? undefined : stripSlash(path),
          previousPath: optStr(change.originalPath)?.replace(/^\//, ""),
          status: changeStatus(str(change.changeType)),
          changeTrackingId:
            typeof change.changeTrackingId === "number" ? change.changeTrackingId : undefined,
        });
      }
      const next = typeof body.nextSkip === "number" ? body.nextSkip : 0;
      if (next === 0) return { iterationId, entries };
      skip = next;
    }
    throw new Error(
      `pull request ${number} has more changes than ${MAX_CHANGE_PAGES * CHANGES_PAGE_SIZE}`,
    );
  }

  private get(path: string, query: Record<string, string> = {}): Promise<Json> {
    return this.request("GET", path, query);
  }

  private send(method: "POST" | "PATCH", path: string, payload: Json | Json[]): Promise<Json> {
    return this.request(method, path, {}, payload);
  }

  private async request(
    method: string,
    path: string,
    query: Record<string, string>,
    payload?: Json | Json[],
    base: string = this.base,
  ): Promise<Json> {
    const url = new URL(`${base}${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    url.searchParams.set("api-version", API_VERSION);
    const headers: Record<string, string> = {
      Authorization: this.authorization,
      Accept: "application/json",
    };
    if (payload !== undefined) headers["Content-Type"] = "application/json";
    const send = () =>
      this.fetchImpl(url, {
        method,
        headers,
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        // A redirect would carry the Authorization header to wherever it points.
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    let response = await send();
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      const wait = retryWaitMs(response);
      if (wait === undefined) break;
      await response.body?.cancel();
      await this.sleep(wait);
      response = await send();
    }
    const text = await response.text();
    if (!response.ok) {
      throw new HostApiError(
        "azure-devops",
        response.status,
        method,
        url.pathname,
        errorDetail(text),
      );
    }
    if (text === "") return {};
    try {
      return rec(JSON.parse(text));
    } catch {
      // Azure DevOps answers an expired or missing credential with a 200 and an HTML sign-in page.
      throw new HostApiError(
        "azure-devops",
        response.status,
        method,
        path,
        "the response is not JSON (sign-in page?)",
      );
    }
  }
}

const STATUS_GENRE = "arkwarden";

/** The organisation a collection URL names: `dev.azure.com/<org>` or `<org>.visualstudio.com`. */
function organisationOf(url: URL): string {
  if (url.hostname.toLowerCase() !== "dev.azure.com") return url.hostname.split(".")[0] ?? "";
  const org = url.pathname.split("/").find((segment) => segment !== "");
  if (org === undefined) throw new Error(`no organisation in ${url.origin}${url.pathname}`);
  return decodeURIComponent(org);
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STATUS_STATES = {
  pending: "pending",
  success: "succeeded",
  failure: "failed",
  error: "error",
} as const;

interface ChangeEntry {
  path: string | undefined;
  previousPath: string | undefined;
  status: HostChangeStatus;
  changeTrackingId: number | undefined;
}

interface LatestChanges {
  iterationId: number;
  entries: ChangeEntry[];
}

/** VersionControlChangeType is a flags enum, rendered as `edit, rename` when several apply. */
function changeStatus(changeType: string): HostChangeStatus {
  const flags = changeType.split(",").map((f) => f.trim().toLowerCase());
  if (flags.includes("delete")) return "removed";
  if (flags.includes("rename") || flags.includes("sourcerename") || flags.includes("targetrename"))
    return "renamed";
  if (flags.includes("add") || flags.includes("undelete")) return "added";
  return "modified";
}

/** `active` and `pending` need attention; `fixed`, `wontFix`, `closed` and `byDesign` are done. */
function openStatus(status: unknown): boolean {
  return (
    status === undefined || status === "active" || status === "pending" || status === "unknown"
  );
}

function anchorOf(context: Json): HostAnchor | undefined {
  const path = optStr(context.filePath);
  const line = rec(context.rightFileStart).line ?? rec(context.leftFileStart).line;
  if (path === undefined || typeof line !== "number") return undefined;
  return { path: stripSlash(path), line };
}

/**
 * Thread properties are a typed bag: `{ key: { $type, $value } }`. We only write and read strings.
 * Source: the PropertiesCollection definition and the "With properties" sample on the Pull Request
 * Statuses - Create page.
 */
function wrapProperties(properties: Readonly<Record<string, string>>): Json {
  const wrapped: Json = {};
  for (const [key, value] of Object.entries(properties)) {
    wrapped[key] = { $type: "System.String", $value: value };
  }
  return wrapped;
}

function unwrapProperties(properties: Json): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(properties)) {
    const value = rec(raw).$value;
    if (typeof value === "string") out[key] = value;
    else if (typeof value === "number" || typeof value === "boolean") out[key] = String(value);
  }
  return out;
}

function errorDetail(text: string): string {
  try {
    const message = rec(JSON.parse(text)).message;
    if (typeof message === "string") return message.slice(0, 300);
  } catch {
    // not JSON
  }
  return text.slice(0, 300);
}

/** A number that goes into a URL path: refuses anything else, so a bad id cannot reshape the route. */
function id(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`not a valid id: ${value}`);
  return value;
}

const stripSlash = (path: string): string => path.replace(/^\/+/, "");
const rec = (value: unknown): Json =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const optStr = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;
