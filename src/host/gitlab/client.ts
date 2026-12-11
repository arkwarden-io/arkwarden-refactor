// SPDX-License-Identifier: AGPL-3.0-or-later

import { PRODUCT_SLUG } from "#app/brand";
import { MAX_RETRIES, retryWaitMs } from "#app/host/retry";
import {
  AnchorNotInDiffError,
  type GitHostClient,
  type HostAnchor,
  HostApiError,
  type HostCapabilities,
  type HostChangedFile,
  type HostComment,
  type HostPullRequest,
  type HostRepository,
  type HostThread,
  type NewStatus,
  type NewThread,
  StaleStatusError,
} from "#app/host/types";

/**
 * GitLab REST v4 client for the calls a merge request review needs.
 *
 * Each method cites its reference page (docs.gitlab.com/api/<page>, read 2026-12-10). The recorded
 * responses in `client.test.ts` are shaped from those pages; nothing here has run against a live
 * GitLab yet (plan spikes GL-S3, GL-S7, GL-S8).
 *
 * Identifiers: the seam keys a thread by a number, and GitLab keys a discussion by a 40 character
 * hex string. A thread's id here is the id of its FIRST NOTE (a number), and the client keeps the
 * note-to-discussion mapping it has seen, reading the discussions again when it has not.
 */

/** The only host a token may be sent to in this release (plan decision D5). */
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

export class GitLabClient implements GitHostClient {
  readonly host = "gitlab" as const;
  readonly capabilities: HostCapabilities = {
    threads: true,
    atomicReview: false,
    // Discussions carry no properties: our threads are found by a hidden marker line and the
    // token's own author name (see `PROPERTY_MARKER`).
    threadProperties: false,
    // Update a merge request takes `add_labels`.
    labels: true,
    resolveThreads: true,
    commitStatuses: true,
    // Create a merge request takes `labels`.
    prLabelsOnCreate: true,
    // The Commit Statuses page documents no limit on `description`.
    statusDescriptionMax: undefined,
    // `reviewer_ids` are user ids, which the environment does not give for a login.
    reviewersByLogin: false,
    // `refs/merge-requests/<iid>/head` exists (plan section 5.2) but is not confirmed by a spike (GL-S4).
    pullRequestHeadRef: false,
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
      isPrivate: str(project.visibility) !== "public",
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
      isFork: mr.source_project_id !== mr.target_project_id,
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
   * gate (plan decision D7: the job result is the gate), kept so a caller that wants a named status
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

/** A marked property: `<!-- arkwarden:prop key=<encoded> value=<encoded> -->`, invisible in the rendered comment. */
const PROPERTY_MARKER = new RegExp(`<!-- ${PRODUCT_SLUG}:prop key=(\\S+) value=(\\S*) -->`, "g");

// `-` is encoded too: `--` is not allowed inside an HTML comment.
const enc = (s: string): string => encodeURIComponent(s).replace(/-/g, "%2D");

function withMarkers(
  body: string,
  properties: Readonly<Record<string, string>> | undefined,
): string {
  const markers = Object.entries(properties ?? {}).map(
    ([key, value]) => `<!-- ${PRODUCT_SLUG}:prop key=${enc(key)} value=${enc(value)} -->`,
  );
  const text = inert(body);
  return cap(markers.length === 0 ? text : `${text}\n\n${markers.join("\n")}`);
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

/** Cuts a body at the API limit. Markers sit at the end, so a cut body loses them: callers shorten first. */
function cap(body: string): string {
  return body.length <= MAX_BODY ? body : body.slice(0, MAX_BODY);
}

function readMarkers(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of body.matchAll(PROPERTY_MARKER)) {
    try {
      out[decodeURIComponent(match[1] ?? "")] = decodeURIComponent(match[2] ?? "");
    } catch {
      // a malformed escape is not ours
    }
  }
  return out;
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
