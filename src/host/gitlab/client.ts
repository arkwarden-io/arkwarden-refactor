// SPDX-License-Identifier: AGPL-3.0-or-later

import { PRODUCT_SLUG } from "#app/brand";
import { appendMarkers, readMarkers } from "#app/host/markers";
import { MAX_RETRIES, retryWaitMs } from "#app/host/retry";
import {
  AnchorNotInDiffError,
  type GitHostClient,
  type GitHostWriter,
  type HostAnchor,
  HostApiError,
  type HostCapabilities,
  type HostChangedFile,
  type HostComment,
  type HostCreatedPullRequest,
  type HostPullRequest,
  type HostRepository,
  type HostThread,
  type NewPullRequest,
  type NewStatus,
  type NewThread,
  type PullRequestUpdate,
  StaleStatusError,
} from "#app/host/types";

/**
 * GitLab REST v4 client for the calls a merge request review needs.
 *
 * Each method cites its reference page (docs.gitlab.com/api/<page>, read 2026-12-10). What the
 * findings gate calls (the current user, Get single MR, the discussion list, create and resolve a
 * thread) has run against a live GitLab.com project; `client.test.ts` keeps those responses under
 * "recorded from a live project". The other methods are shaped from the reference pages.
 *
 * Identifiers: the seam keys a thread by a number, and GitLab keys a discussion by a 40 character
 * hex string. A thread's id here is the id of its FIRST NOTE (a number), and the client keeps the
 * note-to-discussion mapping it has seen, reading the discussions again when it has not.
 */

/**
 * A GitLab visibility level as the engine reads it. `internal` is readable by every signed-in
 * user of the instance, which on GitLab.com is anyone who signs up, so it counts as `public`, on a
 * self-managed instance too. `private` is private; anything else is unknown (`undefined`), which
 * the caller treats as public.
 */
export function gitlabVisibility(value: unknown): "public" | "private" | undefined {
  if (value === "private") return "private";
  if (value === "public" || value === "internal") return "public";
  return undefined;
}

/** The only host a token may be sent to: GitLab.com. A self-managed instance is not supported. */
const ALLOWED_HOST = "gitlab.com";

const PAGE_SIZE = 100;
/** Pages to read before giving up (100 per page). */
const MAX_PAGES = 50;

/** The longest comment this client sends. The API takes 1 000 000 characters; a report is far shorter. */
const MAX_BODY = 1_000_000;

export interface GitLabClientOptions {
  /** `https://gitlab.com/api/v4`, from `CiContext.apiUrl`. */
  readonly apiUrl: string;
  /** The numeric project id (`CI_PROJECT_ID`): it survives a rename and a move. */
  readonly projectId: string;
  /** A personal access token (a service account's) with the `api` scope. */
  readonly token: string;
  /** Injected for tests. */
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /** Injected for tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

interface Json {
  [key: string]: unknown;
}

interface Reply {
  readonly json: unknown;
  /** `x-next-page`, empty on the last page. */
  readonly nextPage: string | undefined;
}

export class GitLabClient implements GitHostClient, GitHostWriter {
  readonly host = "gitlab" as const;
  readonly capabilities: HostCapabilities = {
    threads: true,
    atomicReview: false,
    // Discussions carry no properties: our threads are found by a hidden marker line and the
    // token's own author name (see `host/markers.ts`).
    threadProperties: false,
    // Update a merge request takes `add_labels`.
    labels: true,
    resolveThreads: true,
    commitStatuses: true,
    // Create a merge request takes `labels`.
    prLabelsOnCreate: true,
    // The Commit Statuses page documents no limit on `description`.
    statusDescriptionMax: undefined,
    // `reviewer_ids` are user ids; a username is resolved with Users - List users (`username=`).
    reviewersByLogin: true,
    // `refs/merge-requests/<iid>/head` ("Check out merge requests locally"), fork merge requests
    // included: GitLab keeps the head ref in the target project. Not yet fetched in a live run.
    pullRequestHeadRef: true,
  };

  private readonly options: GitLabClientOptions;
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly diffCache = new Map<number, Promise<DiffFile[]>>();
  private readonly refsCache = new Map<number, Promise<DiffRefs>>();
  private readonly discussionOfNote = new Map<number, string>();
  private viewer: Promise<string> | undefined;

  constructor(options: GitLabClientOptions) {
    this.options = options;
    const url = new URL(options.apiUrl);
    if (url.protocol !== "https:" || url.hostname !== ALLOWED_HOST) {
      throw new Error(`refusing to send a GitLab credential to ${url.origin}`);
    }
    if (options.token === "") throw new Error("the GitLab token is empty");
    if (!/^\d+$/.test(options.projectId)) {
      throw new Error(`the GitLab project id is not a number: ${options.projectId}`);
    }
    this.base = url.origin + url.pathname.replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  }

  /** Projects - Get single project. */
  async getRepository(): Promise<HostRepository> {
    const project = rec((await this.request("GET", this.projectPath(""))).json);
    return {
      defaultBranch: str(project.default_branch),
      // only a project it states as private (`gitlabVisibility`): one it does not state is not
      // taken for private, so a reader that hides findings on a public project fails closed
      isPrivate: gitlabVisibility(project.visibility) === "private",
    };
  }

  /** Merge requests - Get single MR. */
  async getPullRequest(number: number): Promise<HostPullRequest> {
    const mr = rec((await this.request("GET", this.mrPath(number, ""))).json);
    const state = str(mr.state);
    return {
      number: Number(mr.iid ?? number),
      title: str(mr.title),
      body: str(mr.description),
      // opened | closed | merged | locked (locked is a merge in progress).
      state: state === "merged" ? "merged" : state === "closed" ? "closed" : "open",
      draft: mr.draft === true,
      author: str(rec(mr.author).username),
      baseRef: str(mr.target_branch),
      headRef: str(mr.source_branch),
      headSha: optStr(rec(mr.diff_refs).head_sha) ?? optStr(mr.sha),
      // not a fork only when both ids are there and agree: a missing id reads as a fork
      isFork: !(
        mr.source_project_id !== undefined &&
        mr.source_project_id !== null &&
        mr.source_project_id === mr.target_project_id
      ),
      labels: arr(mr.labels)
        .map((label) => (typeof label === "string" ? label : str(rec(label).name)))
        .filter((name) => name !== ""),
    };
  }

  /** Merge requests - List merge request diffs, paged until `x-next-page` is empty. */
  async listChangedFiles(number: number): Promise<HostChangedFile[]> {
    return (await this.diffs(number)).map((file) => ({
      path: file.newPath,
      status: file.status,
      previousPath: file.status === "renamed" ? file.oldPath : undefined,
    }));
  }

  /** Discussions - List project merge request discussion items. */
  async listThreads(number: number): Promise<HostThread[]> {
    const raw = await this.pages(this.mrPath(number, "/discussions"));
    const threads: HostThread[] = [];
    for (const item of raw) {
      const discussion = rec(item);
      const notes = arr(discussion.notes)
        .map(rec)
        // System notes (a label change, a push) are not part of a conversation.
        .filter((note) => note.system !== true);
      const first = notes[0];
      if (first === undefined) continue;
      const discussionId = str(discussion.id);
      const comments: HostComment[] = notes.map((note) => ({
        id: Number(note.id),
        author: str(rec(note.author).username),
        body: str(note.body),
      }));
      const resolvable = notes.filter((note) => note.resolvable === true);
      threads.push({
        id: Number(first.id),
        state:
          resolvable.length > 0 && resolvable.every((note) => note.resolved === true)
            ? "resolved"
            : "open",
        anchor: anchorOf(rec(first.position)),
        comments,
        properties: await this.propertiesOf(comments[0]),
      });
      if (discussionId !== "") this.discussionOfNote.set(Number(first.id), discussionId);
    }
    return threads;
  }

  /**
   * Discussions - Create new merge request thread. With an anchor the `position` is built from the
   * merge request's `diff_refs` and the file's diff: an added line takes `new_line` only, an
   * unchanged line in a hunk takes both `old_line` and `new_line`. Properties are written as a
   * hidden marker line at the end of the body.
   */
  async createThread(number: number, thread: NewThread): Promise<number> {
    const payload: Json = { body: withMarkers(thread.body, thread.properties) };
    if (thread.anchor !== undefined) {
      const [refs, files] = await Promise.all([this.diffRefs(number), this.diffs(number)]);
      const file = files.find((f) => f.newPath === thread.anchor?.path);
      const located = file === undefined ? undefined : locate(file, thread.anchor.line);
      if (file === undefined || located === undefined)
        throw new AnchorNotInDiffError(thread.anchor);
      payload.position = {
        position_type: "text",
        base_sha: refs.base,
        start_sha: refs.start,
        head_sha: refs.head,
        old_path: file.oldPath,
        new_path: file.newPath,
        new_line: thread.anchor.line,
        ...(located.oldLine === undefined ? {} : { old_line: located.oldLine }),
      };
    }
    const created = rec(
      (await this.request("POST", this.mrPath(number, "/discussions"), {}, payload)).json,
    );
    const noteId = Number(rec(arr(created.notes)[0]).id);
    if (!Number.isFinite(noteId)) {
      throw new HostApiError(
        "gitlab",
        201,
        "POST",
        this.mrPath(number, "/discussions"),
        "no note in the response",
      );
    }
    this.discussionOfNote.set(noteId, str(created.id));
    return noteId;
  }

  /** Discussions - Add note to existing merge request thread. */
  async replyToThread(number: number, threadId: number, body: string): Promise<void> {
    const discussion = await this.discussionId(number, threadId);
    await this.request(
      "POST",
      this.mrPath(number, `/discussions/${discussion}/notes`),
      {},
      {
        body: cap(inert(body)),
      },
    );
  }

  /** Discussions - Resolve a merge request thread: `PUT .../discussions/:id?resolved=true`. */
  async setThreadResolved(number: number, threadId: number, resolved: boolean): Promise<void> {
    const discussion = await this.discussionId(number, threadId);
    await this.request("PUT", this.mrPath(number, `/discussions/${discussion}`), {
      resolved: String(resolved),
    });
  }

  /**
   * Commits - Set commit pipeline status, on the merge request's head commit. Not used by the
   * gate (the job's own result is the gate), kept so a caller that wants a named status
   * has one. With `commitSha` the status goes on exactly that commit, and a commit the merge
   * request no longer has as its head throws {@link StaleStatusError}: a status for an older push
   * must not land on the newer code.
   */
  async setStatus(number: number, status: NewStatus): Promise<void> {
    const { head } = await this.diffRefs(number);
    if (status.commitSha !== undefined && status.commitSha.toLowerCase() !== head.toLowerCase()) {
      throw new StaleStatusError(status.commitSha);
    }
    const payload: Json = {
      state: STATUS_STATES[status.state],
      name: `${PRODUCT_SLUG}/${status.name}`,
      description: status.description,
    };
    if (status.targetUrl !== undefined) payload.target_url = status.targetUrl;
    await this.request("POST", this.projectPath(`/statuses/${head}`), {}, payload);
  }

  // The writer methods below are written to the Merge requests and Users reference pages; none has
  // run against a live GitLab yet.

  /**
   * Merge requests - Create a merge request. `labels` is a comma-separated string and creates a
   * label on first use. There is no draft flag: a draft is a title that starts with `Draft:`. The
   * description goes through {@link inert}, because GitLab runs the quick actions (`/merge`,
   * `/approve`) a description holds when the merge request is created, with the token's rights.
   */
  async createPullRequest(pullRequest: NewPullRequest): Promise<HostCreatedPullRequest> {
    const payload: Json = {
      source_branch: pullRequest.head,
      target_branch: pullRequest.base,
      title: draftTitle(pullRequest.title, pullRequest.draft ?? false),
      description: cap(inert(pullRequest.body)),
    };
    if (pullRequest.labels !== undefined && pullRequest.labels.length > 0) {
      payload.labels = labelList(pullRequest.labels);
    }
    const created = rec(
      (await this.request("POST", this.projectPath("/merge_requests"), {}, payload)).json,
    );
    const number = Number(created.iid);
    return {
      number,
      id: Number(created.id),
      url: str(created.web_url),
      title: str(created.title) || pullRequest.title,
      head: str(created.source_branch) || pullRequest.head,
      headSha: optStr(created.sha),
      base: str(created.target_branch) || pullRequest.base,
      nodeId: undefined,
    };
  }

  /**
   * Merge requests - Update a merge request. `closed` is `state_event: close`, `open` is `reopen`.
   * A draft change rewrites the `Draft:` prefix, so without a new title the current one is read.
   * The description is made {@link inert}: quick actions run on an update too.
   */
  async updatePullRequest(
    number: number,
    update: PullRequestUpdate,
  ): Promise<{ readonly number: number; readonly url: string }> {
    const payload: Json = {};
    if (update.draft !== undefined) {
      const title =
        update.title ?? str(rec((await this.request("GET", this.mrPath(number, ""))).json).title);
      payload.title = draftTitle(title, update.draft);
    } else if (update.title !== undefined) {
      // a new title keeps the draft state the merge request has: the prefix is part of the title
      const current = str(rec((await this.request("GET", this.mrPath(number, ""))).json).title);
      payload.title = draftTitle(update.title, DRAFT_PREFIX.test(current));
    }
    if (update.body !== undefined) payload.description = cap(inert(update.body));
    if (update.state !== undefined) {
      payload.state_event = update.state === "closed" ? "close" : "reopen";
    }
    const updated = rec((await this.request("PUT", this.mrPath(number, ""), {}, payload)).json);
    return { number, url: str(updated.web_url) };
  }

  /** Merge requests - Update a merge request with `add_labels`. Returns the labels the response lists. */
  async addLabels(number: number, labels: readonly string[]): Promise<string[]> {
    if (labels.length === 0) return [];
    const updated = rec(
      (await this.request("PUT", this.mrPath(number, ""), {}, { add_labels: labelList(labels) }))
        .json,
    );
    return arr(updated.labels)
      .map((label) => (typeof label === "string" ? label : str(rec(label).name)))
      .filter((name) => name !== "");
  }

  /**
   * Merge requests - Update a merge request with `reviewer_ids`, which REPLACES the set: the
   * current reviewers are read first and kept. A reviewer is a numeric user id or a username,
   * resolved with Users - List users (`username=`, an exact match); a username that matches no
   * user, or several, is refused before anything is written.
   */
  async requestReviewers(number: number, reviewers: readonly string[]): Promise<void> {
    const path = this.mrPath(number, "");
    if (reviewers.length === 0) return;
    const wanted: number[] = [];
    for (const reviewer of reviewers) wanted.push(await this.userId(reviewer));
    const mr = rec((await this.request("GET", path)).json);
    const current = arr(mr.reviewers)
      .map((user) => rec(user).id)
      .filter((userId): userId is number => typeof userId === "number");
    const ids = [...new Set([...current, ...wanted])];
    if (ids.length === current.length) return;
    await this.request("PUT", path, {}, { reviewer_ids: ids });
  }

  /** `+refs/merge-requests/5/head:mr-5` with `into`, the bare source without. */
  fetchPullRequestRefspec(number: number, into?: string): string {
    const source = `refs/merge-requests/${id(number)}/head`;
    return into === undefined ? source : `+${source}:${into}`;
  }

  /**
   * The HTTPS clone URL of a project on this instance; `repository` is its full path, which can
   * nest (`group/sub/project`). No credential in it: git gets that through its askpass helper.
   */
  pushUrl(repository: string): string {
    const segments = repository.split("/");
    if (segments.length < 2 || !segments.every((s) => /^[\w.][\w.-]*$/.test(s) && s !== "..")) {
      throw new Error(`not a GitLab project path (expected <namespace>/<project>): ${repository}`);
    }
    return `${new URL(this.base).origin}/${repository}.git`;
  }

  /** A numeric user id as it is, or a username through Users - List users. */
  private async userId(reviewer: string): Promise<number> {
    const value = reviewer.trim().replace(/^@/, "");
    if (/^\d+$/.test(value)) return id(Number(value));
    if (value === "") throw new Error("an empty reviewer cannot be resolved");
    const users = arr((await this.request("GET", "/users", { username: value })).json).map(rec);
    const only = users.length === 1 ? users[0] : undefined;
    if (only === undefined || typeof only.id !== "number") {
      throw new Error(
        `reviewer "${value}" matches ${users.length} GitLab users; name exactly one (a username or user id)`,
      );
    }
    return only.id;
  }

  /** Users - Get the current user: the author name our own marked threads carry. */
  private currentUser(): Promise<string> {
    if (this.viewer === undefined) {
      const pending = this.request("GET", "/user").then((reply) => str(rec(reply.json).username));
      this.viewer = pending;
      pending.catch(() => {
        this.viewer = undefined;
      });
    }
    return this.viewer;
  }

  /**
   * The marked properties of a thread's first comment, honoured only when the token's own user
   * wrote it: a person who pastes a marker into their own comment gains nothing.
   */
  private async propertiesOf(first: HostComment | undefined): Promise<Record<string, string>> {
    if (first === undefined) return {};
    const marked = readMarkers(first.body);
    if (Object.keys(marked).length === 0) return {};
    return first.author !== "" && first.author === (await this.currentUser()) ? marked : {};
  }

  private async discussionId(number: number, noteId: number): Promise<string> {
    const known = this.discussionOfNote.get(noteId);
    if (known !== undefined) return known;
    await this.listThreads(number);
    const found = this.discussionOfNote.get(noteId);
    if (found === undefined) throw new Error(`merge request ${number} has no thread ${noteId}`);
    return found;
  }

  private diffRefs(number: number): Promise<DiffRefs> {
    return cached(this.refsCache, number, async () => {
      const mr = rec((await this.request("GET", this.mrPath(number, ""))).json);
      const refs = rec(mr.diff_refs);
      const base = optStr(refs.base_sha);
      const start = optStr(refs.start_sha);
      const head = optStr(refs.head_sha);
      if (base === undefined || start === undefined || head === undefined) {
        // Empty on a merge request that was just created; GitLab fills it in asynchronously.
        throw new Error(`merge request ${number} has no diff_refs yet; try again in a moment`);
      }
      return { base, start, head };
    });
  }

  private diffs(number: number): Promise<DiffFile[]> {
    return cached(this.diffCache, number, async () => {
      const raw = await this.pages(this.mrPath(number, "/diffs"));
      const files: DiffFile[] = [];
      for (const item of raw) {
        const file = rec(item);
        const newPath = optStr(file.new_path);
        if (newPath === undefined) continue;
        files.push({
          oldPath: optStr(file.old_path) ?? newPath,
          newPath,
          status:
            file.deleted_file === true
              ? "removed"
              : file.new_file === true
                ? "added"
                : file.renamed_file === true
                  ? "renamed"
                  : "modified",
          diff: str(file.diff),
        });
      }
      return files;
    });
  }

  private projectPath(suffix: string): string {
    return `/projects/${encodeURIComponent(this.options.projectId)}${suffix}`;
  }

  private mrPath(number: number, suffix: string): string {
    return this.projectPath(`/merge_requests/${id(number)}${suffix}`);
  }

  /** Every item of a list endpoint, following `x-next-page`. */
  private async pages(path: string): Promise<unknown[]> {
    const items: unknown[] = [];
    let page = "1";
    for (let read = 0; read < MAX_PAGES; read++) {
      const reply = await this.request("GET", path, { per_page: String(PAGE_SIZE), page });
      items.push(...arr(reply.json));
      if (reply.nextPage === undefined) return items;
      page = reply.nextPage;
    }
    throw new Error(`${path} has more than ${MAX_PAGES * PAGE_SIZE} items`);
  }

  private async request(
    method: string,
    path: string,
    query: Record<string, string> = {},
    payload?: Json,
  ): Promise<Reply> {
    const url = new URL(`${this.base}${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const headers: Record<string, string> = {
      "PRIVATE-TOKEN": this.options.token,
      Accept: "application/json",
    };
    if (payload !== undefined) headers["Content-Type"] = "application/json";
    const send = () =>
      this.fetchImpl(url, {
        method,
        headers,
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        // A redirect would carry the token to wherever it points.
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
      throw new HostApiError("gitlab", response.status, method, url.pathname, errorDetail(text));
    }
    const nextPage = response.headers.get("x-next-page")?.trim();
    const next = nextPage === undefined || nextPage === "" ? undefined : nextPage;
    if (text === "") return { json: {}, nextPage: next };
    try {
      return { json: JSON.parse(text), nextPage: next };
    } catch {
      // A sign-in page for an expired or missing credential is HTML, not JSON.
      throw new HostApiError(
        "gitlab",
        response.status,
        method,
        url.pathname,
        "the response is not JSON",
      );
    }
  }
}

interface DiffRefs {
  base: string;
  start: string;
  head: string;
}

interface DiffFile {
  oldPath: string;
  newPath: string;
  status: HostChangedFile["status"];
  diff: string;
}

const STATUS_STATES = {
  pending: "pending",
  success: "success",
  failure: "failed",
  error: "failed",
} as const;

function withMarkers(
  body: string,
  properties: Readonly<Record<string, string>> | undefined,
): string {
  return cap(appendMarkers(inert(body), properties));
}

/**
 * What GitLab Flavored Markdown turns into a link or a mention
 * (https://docs.gitlab.com/user/markdown/#gitlab-specific-references): a sigil in front of an id or
 * a name, a `GL-` id, a `[type:id]` or `[[wiki]]` reference, `namespace/project>`. A URL is matched
 * first and kept up to a character that ends a link in Markdown or HTML, so a link we write is not
 * cut and a reference after the link is still neutralised.
 */
const GITLAB_REFERENCE = new RegExp(
  [
    "(?<url>\\bhttps?://[^\\s<>()\\[\\]\"'`]+)",
    "(?<sigil>[#!$&]|GL-)(?=\\d)",
    '(?<name>~|[@%])(?=[\\p{L}\\p{N}_"])',
    "(?<special>[*^])(?=iteration:|alert#)",
    "(?<bracket>\\[)(?=\\[|[a-z_]+:)",
    "(?<project>(?<=[\\w.-]/[\\w.-]+))>",
  ].join("|"),
  "giu",
);

/**
 * An HTML entity. GitLab resolves references on the rendered text, so `&#64;user`, `&commat;user`
 * or `&num;12` spell a mention or a link. The `&` is escaped, which shows the entity as written.
 * `&lt;` is left: it is how `<` is already escaped, and it spells no sigil. This runs before the
 * `<!--` escape below, which writes `&lt;` itself.
 */
const HTML_ENTITY = /&(?=#\d+;|#x[0-9a-f]+;|(?!lt;)[a-z][a-z0-9]*;)/gi;

/**
 * Makes text from the merge request inert in a note. GitLab runs a quick action (`/approve`,
 * `/merge`, `/label`) for a line that starts with `/`, with the rights of the token that posts the
 * note, so a zero-width space goes in front of such a line. An HTML comment opened in the text could
 * hide the rest of the note, so `<!--` is escaped; the markers are added after this. A reference
 * (`!12`, `#12`, `$12`, `&12`, `~label`, `%milestone`, `@user`) gets a zero-width space after its
 * sigil, so it links and notifies no one.
 */
export function inert(body: string): string {
  return body
    .replace(HTML_ENTITY, "&amp;")
    .replace(/<!--/g, "&lt;!--")
    .replace(/^(\s*)\//gm, "$1\u200b/")
    .replace(GITLAB_REFERENCE, neutraliseReference);
}

function neutraliseReference(match: string, ...args: unknown[]): string {
  const groups = args[args.length - 1] as Record<string, string | undefined>;
  if (groups.url !== undefined) return match;
  if (groups.project !== undefined) return `\u200b${match}`;
  return `${match}\u200b`;
}

/** GitLab's draft marker is a title prefix ("Mark merge requests as drafts"); `[Draft]` and `(Draft)` count too. */
const DRAFT_PREFIX = /^\s*(?:draft:|\[draft\]|\(draft\))\s*/i;

function draftTitle(title: string, draft: boolean): string {
  const bare = title.replace(DRAFT_PREFIX, "");
  return draft ? `Draft: ${bare}` : bare;
}

/** A comma-separated label list; a comma inside a name would split it, so it is refused. */
function labelList(labels: readonly string[]): string {
  for (const label of labels) {
    if (label.includes(",")) throw new Error(`a GitLab label cannot contain a comma: ${label}`);
  }
  return labels.join(",");
}

/** Cuts a body at the API limit. Markers sit at the end, so a cut body loses them: callers shorten first. */
function cap(body: string): string {
  return body.length <= MAX_BODY ? body : body.slice(0, MAX_BODY);
}

/**
 * Where a new-side line sits in a file's diff, or `undefined` when it is not part of it. The
 * `diff` text has no file header, only hunks (`@@ -a,b +c,d @@`) of ` `, `+` and `-` lines.
 */
function locate(file: DiffFile, line: number): { oldLine: number | undefined } | undefined {
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const text of file.diff.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk !== null) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    const mark = text[0];
    if (mark === "+") {
      if (newLine === line) return { oldLine: undefined };
      newLine++;
    } else if (mark === "-") {
      oldLine++;
    } else if (mark === " ") {
      if (newLine === line) return { oldLine };
      oldLine++;
      newLine++;
    }
    // `\ No newline at end of file` and the empty tail belong to no line.
  }
  return undefined;
}

function anchorOf(position: Json): HostAnchor | undefined {
  const path = optStr(position.new_path);
  const line = position.new_line;
  if (path === undefined || typeof line !== "number") return undefined;
  return { path, line };
}

function errorDetail(text: string): string {
  try {
    const body = rec(JSON.parse(text));
    const message = body.message ?? body.error;
    if (typeof message === "string") return message.slice(0, 300);
    if (message !== undefined) return JSON.stringify(message).slice(0, 300);
  } catch {
    // not JSON
  }
  return text.slice(0, 300);
}

function cached<K, V>(cache: Map<K, Promise<V>>, key: K, read: () => Promise<V>): Promise<V> {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const pending = read();
  cache.set(key, pending);
  // A failed read must not be remembered.
  pending.catch(() => cache.delete(key));
  return pending;
}

/** A number that goes into a URL path: refuses anything else, so a bad id cannot reshape the route. */
function id(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`not a valid id: ${value}`);
  return value;
}

const rec = (value: unknown): Json =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const optStr = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;
