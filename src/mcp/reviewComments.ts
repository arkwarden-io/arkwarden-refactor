import { errorMessage } from "@arkwarden/core/errors";
import { isTransientServerError, retry } from "@arkwarden/core/retry";
import { writeToolOutputFile } from "@arkwarden/sandbox/seal";
import type { Octokit } from "@octokit/rest";
import { type } from "arktype";
import type { GitHubToolContext } from "#app/mcp/capabilityContext";
import { assertNoOutsiderText } from "#app/mcp/outsiderGuard";
import { fenceThirdParty, noteReadFrom, onceThreadAuthor } from "#app/mcp/outsiderText";
import type { ThreadSpan } from "#app/mcp/reviewDedup";
import { type CommentMarker, isOwnReviewComment, parseCommentMarker } from "#app/mcp/reviewMarkers";
import { assertTargetInScope, isRunBound } from "#app/mcp/scope";
import { execute, tool } from "#app/mcp/shared";
import type { ToolState } from "#app/toolState";
import { getTempDir } from "#app/utils/env";
import { resolveBodyAssets } from "#app/utils/github/body";
import { stripExistingFooter } from "#app/utils/github/buildArkwardenFooter";
import { log } from "#app/utils/log";
import { transcriptNamed } from "#app/utils/transcriptDetail";
import { type HunkHeader, parseDiffLines } from "#app/utils/unifiedDiff";

/**
 * A GraphQL review-thread fetch worth retrying: an HTTP 5xx / network blip
 * ({@link isTransientServerError}), OR GitHub's transient "Something went wrong
 * while executing your query" — which surfaces both as an HTTP-200
 * `GraphqlResponseError` (message only) and as an HTTP-502 `RequestError`. A
 * blip here would otherwise drop a whole review delivery. Deterministic GraphQL
 * validation errors (bad query, unknown field) don't match and fail fast. #997.
 */
export function isTransientGraphqlError(error: unknown): boolean {
  if (isTransientServerError(error)) return true;
  const msg = errorMessage(error);
  return /something went wrong while executing your query/i.test(msg);
}

// GraphQL query to fetch all review threads for a PR with full comment history
export const REVIEW_THREADS_QUERY = `
query ($owner: String!, $name: String!, $prNumber: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $prNumber) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          path
          line
          startLine
          diffSide
          isResolved
          isOutdated
          comments(first: 50) {
            nodes {
              fullDatabaseId
              body
              bodyHTML
              createdAt
              diffHunk
              line
              startLine
              originalLine
              originalStartLine
              author { login __typename }
              authorAssociation
              pullRequestReview {
                databaseId
                author { login }
              }
              reactionGroups {
                content
                reactors(first: 10) {
                  totalCount
                  nodes {
                    ... on Actor { login }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
`;

/**
 * Lightweight PAGINATED query for the approval and duplicate gates. It fetches
 * each thread's resolved/outdated state, its anchor span, and its ROOT author
 * (oldest comment, hence `comments(first: 1)`) — everything
 * {@link listOpenArkwardenThreads} needs and nothing more. Distinct from
 * {@link REVIEW_THREADS_QUERY} (pages of `first: 100` with full comment
 * bodies) precisely because the invariant must hold on PRs with more than 100
 * threads: a silent first-page cap would let a finding beyond thread #100 slip
 * an approval through.
 */
const OUTSTANDING_THREADS_QUERY = `
query ($owner: String!, $name: String!, $prNumber: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $prNumber) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          startLine
          diffSide
          comments(first: 1) { nodes { databaseId body originalCommit { oid } author { login __typename } } }
        }
      }
    }
  }
}
`;

export type OutstandingThreadsResponse = {
  repository: {
    pullRequest: {
      reviewThreads: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes:
          | ({
              id?: string;
              isResolved: boolean;
              isOutdated?: boolean;
              path?: string;
              line?: number | null;
              startLine?: number | null;
              diffSide?: "LEFT" | "RIGHT";
              comments: {
                nodes:
                  | ({
                      databaseId?: number | null;
                      body?: string | null;
                      originalCommit?: { oid: string } | null;
                      author: { login: string; __typename?: string } | null;
                    } | null)[]
                  | null;
              } | null;
            } | null)[]
          | null;
      } | null;
    } | null;
  } | null;
};

export type OpenArkwardenThread = {
  isOutdated: boolean;
  /** anchor span on the current diff — absent for an outdated thread */
  span?: ThreadSpan;
  /** the thread's GraphQL node id, for resolving it */
  id?: string;
  /** the root comment's REST id, for replying in the thread */
  rootCommentId?: number;
  /** the marker the root comment carries, when the engine wrote one */
  marker?: CommentMarker;
  /** the root comment's body */
  rootBody?: string;
  /** the commit the root comment was made on */
  rootCommit?: string;
};

/**
 * Every unresolved review thread on a PR whose ROOT comment was authored by
 * ArkWarden's bot — the full set of open ArkWarden findings on the PR.
 *
 * Human-reviewer threads are excluded: they belong to those reviewers to
 * resolve. Walks every page (bounded) so a long-lived PR with >100 threads
 * can't hide an outstanding finding.
 *
 * Outdated-but-unresolved threads are INCLUDED, with no span. GitHub marks a
 * thread `[OUTDATED]` when its anchor moved (reformat, rename, force-push),
 * which is not the concern being addressed — so it still counts as outstanding
 * for the approval gate, but carries no line range the duplicate gate could
 * compare against.
 */
export async function listOpenArkwardenThreads(input: {
  octokit: Octokit;
  owner: string;
  name: string;
  pullNumber: number;
}): Promise<OpenArkwardenThread[]> {
  const open: OpenArkwardenThread[] = [];
  let cursor: string | null = null;
  // bound the walk so a misbehaving cursor can't loop forever; 50 pages = 5000
  // threads, orders of magnitude beyond any real PR.
  for (let page = 0; page < 50; page += 1) {
    const response: OutstandingThreadsResponse = await retry(
      () =>
        input.octokit.graphql<OutstandingThreadsResponse>(OUTSTANDING_THREADS_QUERY, {
          owner: input.owner,
          name: input.name,
          prNumber: input.pullNumber,
          cursor,
        }),
      {
        delaysMs: [500, 2_000],
        shouldRetry: isTransientGraphqlError,
        label: "outstanding threads graphql",
      },
    );
    const conn = response.repository?.pullRequest?.reviewThreads;
    for (const thread of conn?.nodes ?? []) {
      if (!thread || thread.isResolved) continue;
      const root = thread.comments?.nodes?.find((c) => c != null);
      const author = root?.author
        ? { login: root.author.login, type: root.author.__typename }
        : null;
      if (!root || !isOwnReviewComment(author, root.body)) continue;
      const entry: OpenArkwardenThread = { isOutdated: thread.isOutdated === true };
      if (thread.id) entry.id = thread.id;
      if (typeof root.databaseId === "number") entry.rootCommentId = root.databaseId;
      const marker = parseCommentMarker(root.body);
      if (marker) entry.marker = marker;
      if (root.body) entry.rootBody = root.body;
      if (root.originalCommit?.oid) entry.rootCommit = root.originalCommit.oid;
      // a thread with no current `line` has no comparable span — outdated, or a
      // file-level comment. counted, never matched against.
      if (!entry.isOutdated && thread.path && thread.line != null) {
        entry.span = {
          path: thread.path,
          side: thread.diffSide === "LEFT" ? "LEFT" : "RIGHT",
          startLine: thread.startLine ?? thread.line,
          line: thread.line,
          ...(marker?.kind === "finding" ? { key: marker.key } : {}),
        };
      }
      open.push(entry);
    }
    if (!conn?.pageInfo.hasNextPage) break;
    cursor = conn.pageInfo.endCursor;
  }
  return open;
}

export type ReviewThreadComment = {
  fullDatabaseId: string | null;
  body: string;
  bodyHTML: string;
  createdAt: string;
  diffHunk: string;
  line: number | null;
  startLine: number | null;
  originalLine: number | null;
  originalStartLine: number | null;
  author: { login: string; __typename?: string } | null;
  /** GraphQL `authorAssociation`: whether the author can write to the repository */
  authorAssociation?: string | null;
  pullRequestReview: {
    databaseId: number | null;
    author: { login: string } | null;
  } | null;
  reactionGroups: Array<{
    content: string;
    reactors: {
      totalCount?: number;
      nodes: Array<{ login: string } | null> | null;
    } | null;
  }> | null;
};

export type ReviewThread = {
  id: string;
  path: string;
  line: number | null;
  startLine: number | null;
  diffSide: "LEFT" | "RIGHT";
  isResolved: boolean;
  isOutdated: boolean;
  comments: {
    nodes: (ReviewThreadComment | null)[] | null;
  } | null;
};

export type ReviewThreadsQueryResponse = {
  repository: {
    pullRequest: {
      reviewThreads: {
        pageInfo?: { hasNextPage: boolean; endCursor: string | null };
        nodes: (ReviewThread | null)[] | null;
      } | null;
    } | null;
  } | null;
};

// how many rendered lines one entry of a `\n`-joined array occupies — so `""`
// is 1 (a blank line), unlike `countLines` in `@arkwarden/ci/diffCoverage`,
// which counts a whole document and answers 0 for empty content.
export function countRenderedLines(str: string): number {
  let count = 1;
  let index = -1;
  // biome-ignore lint/suspicious/noAssignInExpressions: assignment in while condition is intentional for indexOf loop pattern
  while ((index = str.indexOf("\n", index + 1)) !== -1) {
    count++;
  }
  return count;
}

// extract exactly the commented line range from diffHunk, plus context
const CONTEXT_PADDING = 3;

function extractCommentedLines(
  diffHunk: string,
  startLine: number | null,
  endLine: number | null,
  side: "LEFT" | "RIGHT",
): string {
  const [first, ...rest] = parseDiffLines(diffHunk);
  if (rest.length === 0 || first?.kind !== "hunk") return diffHunk;
  const header = first.raw;

  // LEFT = old file (deletions), RIGHT = new file (additions)
  const hunkStart = side === "LEFT" ? first.header.oldStart : first.header.newStart;
  const commentStart = startLine ?? endLine ?? hunkStart;
  const commentEnd = endLine ?? commentStart;

  // number each diff line on the commented side only
  // - lines: old file only (LEFT)
  // + lines: new file only (RIGHT)
  // context lines: both files
  const diffLines = rest.map((line) => {
    let lineNum: number | null = null;
    if (line.kind === "remove") lineNum = side === "LEFT" ? line.oldLine : null;
    else if (line.kind === "add") lineNum = side === "RIGHT" ? line.newLine : null;
    else if (line.kind === "context") lineNum = side === "LEFT" ? line.oldLine : line.newLine;
    return { text: line.raw, lineNum };
  });

  // find lines for comment range with context
  const targetStart = commentStart - CONTEXT_PADDING;
  const targetEnd = commentEnd;

  const result: string[] = [];
  let truncatedBefore = 0;

  for (const [i, dl] of diffLines.entries()) {
    // include if: within target range, OR it's an "other side" line adjacent to included lines
    const inRange = dl.lineNum !== null && dl.lineNum >= targetStart && dl.lineNum <= targetEnd;
    // include opposite-side lines if they're between included lines
    const adjacentOtherSide = dl.lineNum === null && result.length > 0 && i < diffLines.length - 1;

    if (inRange || adjacentOtherSide) {
      result.push(dl.text);
    } else if (result.length === 0) {
      truncatedBefore++;
    }
  }

  if (truncatedBefore > 0) {
    return `${header}\n... (${truncatedBefore} lines above) ...\n${result.join("\n")}`;
  }
  return `${header}\n${result.join("\n")}`;
}

// parsed hunk from a unified diff
export type ParsedHunk = HunkHeader & {
  header: string;
  content: string[];
};

// parse a full file patch into individual hunks
export function parseFilePatches(patch: string): ParsedHunk[] {
  const hunks: ParsedHunk[] = [];
  let currentHunk: ParsedHunk | null = null;

  // the hunk-header match is anchored to line start: an added, removed, or context
  // line whose TEXT contains a hunk-header-shaped substring must not be mistaken for
  // a real hunk boundary — that would mis-key downstream overlap math and show wrong
  // context.
  for (const line of parseDiffLines(patch)) {
    if (line.kind === "hunk") {
      if (currentHunk) hunks.push(currentHunk);
      currentHunk = { ...line.header, header: line.raw, content: [] };
    } else if (currentHunk) {
      currentHunk.content.push(line.raw);
    }
  }
  if (currentHunk) hunks.push(currentHunk);

  return hunks;
}

// find hunks that overlap with a line range (for LEFT or RIGHT side)
function findOverlappingHunks(
  hunks: ParsedHunk[],
  startLine: number,
  endLine: number,
  side: "LEFT" | "RIGHT",
): ParsedHunk[] {
  return hunks.filter((hunk) => {
    const hunkStart = side === "LEFT" ? hunk.oldStart : hunk.newStart;
    const hunkCount = side === "LEFT" ? hunk.oldCount : hunk.newCount;
    const hunkEnd = hunkStart + hunkCount - 1;

    // check for overlap: ranges overlap if start1 <= end2 && start2 <= end1
    return startLine <= hunkEnd && hunkStart <= endLine;
  });
}

// extract diff content from multiple hunks for a comment range
function extractFromFilePatches(
  hunks: ParsedHunk[],
  startLine: number,
  endLine: number,
  side: "LEFT" | "RIGHT",
): string {
  const overlapping = findOverlappingHunks(hunks, startLine, endLine, side);

  if (overlapping.length === 0) {
    return `(no diff hunks found for lines ${startLine}-${endLine})`;
  }

  // a length===1 array always has element 0, so this is `overlapping[0]` without
  // the `!` — the guard carries the non-null.
  const single = overlapping.length === 1 ? overlapping[0] : undefined;
  if (single) {
    // single hunk - use existing extraction logic
    const fullHunk = `${single.header}\n${single.content.join("\n")}`;
    return extractCommentedLines(fullHunk, startLine, endLine, side);
  }

  // multiple hunks - combine them with gap indicators
  const result: string[] = [];
  let prevHunkEnd = 0;

  for (const [i, hunk] of overlapping.entries()) {
    const hunkStart = side === "LEFT" ? hunk.oldStart : hunk.newStart;
    const hunkCount = side === "LEFT" ? hunk.oldCount : hunk.newCount;
    const hunkEnd = hunkStart + hunkCount - 1;

    // add gap indicator if there's a gap between hunks
    if (i > 0 && hunkStart > prevHunkEnd + 1) {
      const gapSize = hunkStart - prevHunkEnd - 1;
      result.push(`\n... (${gapSize} unchanged lines) ...\n`);
    }

    // add the hunk header and content
    result.push(hunk.header);
    result.push(...hunk.content);

    prevHunkEnd = hunkEnd;
  }

  return result.join("\n");
}

const GetReviewComments = type({
  pull_number: type.number.describe("The pull request number"),
  review_id: type.number.describe("The review ID to get comments for"),
});

function hasThumbsUpFrom(comment: ReviewThreadComment, username: string): boolean {
  if (!comment.reactionGroups) return false;
  const thumbsUp = comment.reactionGroups.find((g) => g.content === "THUMBS_UP");
  if (!thumbsUp?.reactors?.nodes) return false;
  const needle = username.toLowerCase();
  return thumbsUp.reactors.nodes.some((r) => r?.login?.toLowerCase() === needle);
}

function threadHasThumbsUpFrom(thread: ReviewThread, username: string): boolean {
  const comments = thread.comments?.nodes ?? [];
  return comments.some((c) => c && hasThumbsUpFrom(c, username));
}

/**
 * render 👍/👎 totals as a `reactions=` tag attribute so the agent sees
 * human feedback on its findings inline with the thread (a 👎 on an arkwarden
 * root comment is false-positive signal; see the IncrementalReview prompt).
 * Only the thumbs contents — the other six reaction types carry no
 * accept/reject semantics — and only when at least one is nonzero, so the
 * common no-reaction case adds zero tokens.
 */
export function formatReactionCounts(comment: ReviewThreadComment): string {
  const count = (content: string): number =>
    comment.reactionGroups?.find((g) => g.content === content)?.reactors?.totalCount ?? 0;
  const up = count("THUMBS_UP");
  const down = count("THUMBS_DOWN");
  if (up === 0 && down === 0) return "";
  const parts = [up > 0 ? `👍${up}` : null, down > 0 ? `👎${down}` : null].filter(Boolean);
  return ` reactions=${parts.join(",")}`;
}

/**
 * formats thread blocks into markdown with TOC and line numbers.
 * extracted for testability.
 */
export function formatReviewThreads(
  threadBlocks: Array<{ path: string; lineRange: string; content: string[] }>,
  header: {
    pullNumber: number;
    reviewId: number;
    reviewer: string;
    reviewBody?: string;
  },
) {
  // header section takes: title (1) + blank (1) + "## TOC" (1) + blank (1) + N TOC entries + blank (1) + "---" (1) + blank (1)
  const tocHeaderLines = 4;
  const tocFooterLines = 3;
  let currentLine = tocHeaderLines + threadBlocks.length + tocFooterLines + 1;

  // account for review body section if present
  const reviewBodyLines: string[] = [];
  if (header.reviewBody) {
    reviewBodyLines.push("## Review Body", "", header.reviewBody, "");
    currentLine += reviewBodyLines.reduce((sum, line) => sum + countRenderedLines(line), 0);
  }

  const tocEntries: string[] = [];
  const threadLines: string[] = [];

  for (const block of threadBlocks) {
    const startLine = currentLine;
    const actualLineCount = block.content.reduce((sum, line) => sum + countRenderedLines(line), 0);
    const endLine = currentLine + actualLineCount - 1;
    tocEntries.push(`- ${block.path}:${block.lineRange} → lines ${startLine}-${endLine}`);
    threadLines.push(...block.content);
    currentLine += actualLineCount;
  }

  const lines: string[] = [];
  lines.push(
    `# Review Threads (${threadBlocks.length}) for PR #${header.pullNumber} - Review ${header.reviewId} by ${header.reviewer}`,
  );
  lines.push("");
  if (threadBlocks.length > 0) {
    lines.push("## TOC");
    lines.push("");
    lines.push(...tocEntries);
    lines.push("");
  }
  lines.push(...reviewBodyLines);
  lines.push("---");
  lines.push("");
  lines.push(...threadLines);

  return {
    toc: tocEntries.join("\n"),
    content: lines.join("\n"),
  };
}

/**
 * builds thread blocks from review threads and file patches.
 * extracted for testability.
 */
export function buildThreadBlocks(
  threads: ReviewThread[],
  filePatchMap: Map<string, ParsedHunk[]>,
  reviewId: number,
) {
  // sort threads by file path, then by line number
  threads.sort((a, b) => {
    const pathCmp = a.path.localeCompare(b.path);
    if (pathCmp !== 0) return pathCmp;
    const aLine = a.startLine ?? a.line ?? 0;
    const bLine = b.startLine ?? b.line ?? 0;
    return aLine - bLine;
  });

  const threadBlocks: Array<{
    path: string;
    lineRange: string;
    content: string[];
  }> = [];

  for (const thread of threads) {
    const allComments = (thread.comments?.nodes ?? []).filter(
      (c): c is ReviewThreadComment => c !== null,
    );
    if (allComments.length === 0) continue;

    // get line info from thread, or fall back to first comment's line info
    const firstComment = allComments[0];
    const line =
      thread.line ?? firstComment?.line ?? firstComment?.originalLine ?? thread.startLine ?? 0;
    const startLine =
      thread.startLine ?? firstComment?.startLine ?? firstComment?.originalStartLine ?? line;
    const lineRange = startLine === line ? `${line}` : `${startLine}-${line}`;
    const block: string[] = [];

    // header with file:line range and status
    const status = thread.isResolved ? " [RESOLVED]" : thread.isOutdated ? " [OUTDATED]" : "";
    block.push(`## ${thread.path}:${lineRange}${status}`);
    block.push("");

    // show all comments in the thread (full conversation history)
    for (const comment of allComments) {
      const author = comment.author?.login ?? "unknown";
      const isTargetReview = comment.pullRequestReview?.databaseId === reviewId;
      const marker = isTargetReview ? " *" : "";

      block.push(
        `\`\`\`\`comment author=${author} id=${comment.fullDatabaseId ?? "unknown"} review=${comment.pullRequestReview?.databaseId ?? "unknown"} thread=${thread.id}${formatReactionCounts(comment)}${marker}`,
      );
      // anyone with an account can write this: it is quoted as data, and a run of
      // four backticks in it cannot close the block it sits in
      block.push(
        comment.body
          ? fenceThirdParty("review comment", author, comment.body.replace(/`{4,}/g, "```"))
          : "(no comment body)",
      );
      block.push("````");
      block.push("");
    }

    // diff context
    const fileHunks = filePatchMap.get(thread.path);
    const firstCommentWithHunk = allComments.find((c) => c.diffHunk);
    let diffContent: string | null = null;

    if (fileHunks && fileHunks.length > 0) {
      const overlapping = findOverlappingHunks(fileHunks, startLine, line, thread.diffSide);
      if (overlapping.length > 0) {
        diffContent = extractFromFilePatches(fileHunks, startLine, line, thread.diffSide);
      }
    }

    if (!diffContent && firstCommentWithHunk) {
      diffContent = extractCommentedLines(
        firstCommentWithHunk.diffHunk,
        startLine,
        line,
        thread.diffSide,
      );
    }

    if (diffContent) {
      block.push(`\`\`\`diff file=${thread.path} lines=${lineRange} side=${thread.diffSide}`);
      block.push(diffContent);
      block.push("```");
      block.push("");
    } else {
      block.push(`\`\`\`diff file=${thread.path} lines=${lineRange} side=${thread.diffSide}`);
      block.push(`(no diff context available - comment on unchanged lines)`);
      block.push("```");
      block.push("");
    }

    threadBlocks.push({ path: thread.path, lineRange, content: block });
  }

  return threadBlocks;
}

const MAX_REVIEW_THREAD_PAGES = 10;

/**
 * `truncated` is true when threads remain after the page cap (`MAX_REVIEW_THREAD_PAGES`
 * pages of 100) or any thread returned a full page of comments (first: 50), meaning some
 * review feedback is NOT in `threads`. Surfaced to the agent so it knows the
 * thread set it's addressing may be incomplete rather than silently dropping
 * the overflow (the cap is only logged for the operator).
 */
async function getReviewThreads(
  input: GetReviewDataInput,
): Promise<{ threads: ReviewThread[]; truncated: boolean }> {
  // a PR can carry more than 100 review threads: follow the cursor, bounded so
  // a pathological PR cannot make this loop for ever.
  const allThreads: (ReviewThread | null)[] = [];
  let cursor: string | null = null;
  let morePages = false;
  for (let page = 0; page < MAX_REVIEW_THREAD_PAGES; page++) {
    const after: string | null = cursor;
    const response: ReviewThreadsQueryResponse = await retry(
      () =>
        input.octokit.graphql<ReviewThreadsQueryResponse>(REVIEW_THREADS_QUERY, {
          owner: input.owner,
          name: input.name,
          prNumber: input.pullNumber,
          cursor: after,
        }),
      {
        delaysMs: [500, 2_000],
        shouldRetry: isTransientGraphqlError,
        label: "reviewThreads graphql",
      },
    );
    const threads = response.repository?.pullRequest?.reviewThreads;
    allThreads.push(...(threads?.nodes ?? []));
    const pageInfo = threads?.pageInfo;
    morePages = pageInfo?.hasNextPage === true && Boolean(pageInfo.endCursor);
    if (!morePages) break;
    cursor = pageInfo?.endCursor ?? null;
  }

  let truncated = false;
  if (morePages) {
    truncated = true;
    log.warning(
      `PR ${input.owner}/${input.name}#${input.pullNumber}: more than ${MAX_REVIEW_THREAD_PAGES * 100} review threads (limit reached, some threads may be missing)`,
    );
  }
  for (const thread of allThreads) {
    if (thread?.comments?.nodes && thread.comments.nodes.length >= 50) {
      truncated = true;
      log.warning(
        `PR ${input.owner}/${input.name}#${input.pullNumber}: review thread${transcriptNamed() ? ` at ${thread.path}:${thread.line}` : ""} has 50 comments (limit reached, some comments may be missing)`,
      );
    }
  }

  const threadsForReview = allThreads.filter((thread): thread is ReviewThread => {
    if (!thread?.comments?.nodes) return false;
    return thread.comments.nodes.some((c) => c?.pullRequestReview?.databaseId === input.reviewId);
  });

  if (!input.approvedBy) {
    return { threads: threadsForReview, truncated };
  }

  const username = input.approvedBy;
  return {
    threads: threadsForReview.filter((thread) => threadHasThumbsUpFrom(thread, username)),
    truncated,
  };
}

interface GetReviewDataInput {
  octokit: Octokit;
  owner: string;
  name: string;
  pullNumber: number;
  reviewId: number;
  approvedBy?: string | undefined;
  tmpdir: string;
  githubToken: string;
  /** the run's state, told when the review is by someone with no write access */
  toolState?: Pick<ToolState, "untrustedTextReason"> | undefined;
}

// pure formatter: takes already-fetched GitHub responses and produces the
// review data the MCP tool returns. extracted from getReviewData so tests
// can drive it from checked-in fixtures without live API access.
//
// `prFiles` may be empty when `threads` is empty — callers that hit the
// network should skip the listFiles call in that case as a perf
// optimization. when both are empty and `review.body` is also empty, the
// formatter returns undefined just like getReviewData.
export interface FormatReviewDataInput {
  review: ReviewResponse;
  threads: ReviewThread[];
  prFiles: ReviewPrFile[];
  pullNumber: number;
  reviewId: number;
}

type ReviewResponse = {
  body: string | null | undefined;
  user: { login: string } | null | undefined;
};

type ReviewPrFile = {
  filename: string;
  patch?: string | undefined;
};

export function formatReviewData(input: FormatReviewDataInput):
  | {
      threadBlocks: Array<{
        path: string;
        lineRange: string;
        content: string[];
      }>;
      reviewer: string;
      formatted: { toc: string; content: string };
    }
  | undefined {
  const rawReviewBody = input.review.body;
  const reviewBody = rawReviewBody ? stripExistingFooter(rawReviewBody) : "";
  const reviewer = input.review.user?.login ?? "unknown";

  if (input.threads.length === 0 && !reviewBody) return undefined;

  let threadBlocks: Array<{
    path: string;
    lineRange: string;
    content: string[];
  }> = [];

  if (input.threads.length > 0) {
    const filePatchMap = new Map<string, ParsedHunk[]>();
    for (const file of input.prFiles) {
      if (file.patch) {
        filePatchMap.set(file.filename, parseFilePatches(file.patch));
      }
    }
    threadBlocks = buildThreadBlocks(input.threads, filePatchMap, input.reviewId);
  }

  const formatted = formatReviewThreads(threadBlocks, {
    pullNumber: input.pullNumber,
    reviewId: input.reviewId,
    reviewer,
    reviewBody: fenceThirdParty("review body", reviewer, reviewBody),
  });

  return { threadBlocks, reviewer, formatted };
}

async function getReviewData(input: GetReviewDataInput): Promise<
  | {
      threadBlocks: Array<{
        path: string;
        lineRange: string;
        content: string[];
      }>;
      reviewer: string;
      formatted: { toc: string; content: string };
      truncated: boolean;
    }
  | undefined
> {
  const [review, threadsResult] = await Promise.all([
    input.octokit.rest.pulls.getReview({
      owner: input.owner,
      repo: input.name,
      pull_number: input.pullNumber,
      review_id: input.reviewId,
      headers: { accept: "application/vnd.github.full+json" },
    }),
    getReviewThreads(input),
  ]);
  const { threads, truncated } = threadsResult;

  if (input.toolState) {
    const run = {
      toolState: input.toolState,
      octokit: input.octokit,
      repo: { owner: input.owner, name: input.name },
    };
    const rev = review.data;
    // a bot's review or comment is judged by who opened the pull request, looked up only if one is read
    const prAuthor = onceThreadAuthor(async () => {
      const { data } = await input.octokit.rest.pulls.get({
        owner: input.owner,
        repo: input.name,
        pull_number: input.pullNumber,
      });
      return { login: data.user?.login, type: data.user?.type };
    });
    await noteReadFrom(
      run,
      { login: rev.user?.login, association: rev.author_association, type: rev.user?.type },
      `review ${input.reviewId}`,
      prAuthor,
    );
    for (const thread of threads) {
      for (const c of thread.comments?.nodes ?? []) {
        if (!c) continue;
        await noteReadFrom(
          run,
          { login: c.author?.login, association: c.authorAssociation, type: c.author?.__typename },
          `a review comment on PR #${input.pullNumber}`,
          prAuthor,
        );
      }
    }
  }

  // skip listFiles when there are no threads — prFiles is only used for
  // building thread blocks, and an empty array short-circuits below.
  const prFiles =
    threads.length > 0
      ? await input.octokit.paginate(input.octokit.rest.pulls.listFiles, {
          owner: input.owner,
          repo: input.name,
          pull_number: input.pullNumber,
          per_page: 100,
        })
      : [];

  if (review.data.body) {
    review.data.body =
      (await resolveBodyAssets({
        body: review.data.body,
        bodyHtml: review.data.body_html,
        tmpdir: input.tmpdir,
        githubToken: input.githubToken,
      })) ?? review.data.body;
  }

  for (const thread of threads) {
    for (const comment of thread.comments?.nodes ?? []) {
      if (comment?.body) {
        comment.body =
          (await resolveBodyAssets({
            body: comment.body,
            bodyHtml: comment.bodyHTML,
            tmpdir: input.tmpdir,
            githubToken: input.githubToken,
          })) ?? comment.body;
      }
    }
  }

  const formatted = formatReviewData({
    review: review.data,
    threads,
    prFiles,
    pullNumber: input.pullNumber,
    reviewId: input.reviewId,
  });
  if (!formatted) return undefined;
  return { ...formatted, truncated };
}

export function GetReviewCommentsTool(ctx: GitHubToolContext) {
  return tool({
    name: "get_review_comments",
    description:
      "Get review comments for a pull request review with full thread context. " +
      "Example: `get_review_comments({ pull_number: 1234, review_id: 567890 })`. " +
      "Automatically filters to approved comments when applicable. " +
      "Returns a TOC and commentsPath pointing to a markdown file with full comment details.",
    parameters: GetReviewComments,
    execute: execute(async (params) => {
      // auto-filter to approved comments when the event has approved_only set
      const approvedBy =
        ctx.payload.event.trigger === "fix_review" && ctx.payload.event.approved_only
          ? ctx.payload.triggerer
          : undefined;

      const result = await getReviewData({
        octokit: ctx.octokit,
        owner: ctx.repo.owner,
        name: ctx.repo.name,
        pullNumber: params.pull_number,
        reviewId: params.review_id,
        approvedBy,
        tmpdir: ctx.tmpdir,
        githubToken: ctx.githubInstallationToken,
        toolState: ctx.toolState,
      });

      if (!result) {
        return {
          review_id: params.review_id,
          pull_number: params.pull_number,
          reviewer: "unknown",
          threadCount: 0,
          commentsPath: null,
          toc: null,
          instructions: approvedBy
            ? `no threads with 👍 from ${approvedBy}`
            : "no threads found for this review",
        };
      }

      const { threadBlocks, reviewer, formatted, truncated } = result;

      const tempDir = getTempDir();
      const filename = `review-${params.review_id}-threads.md`;
      const commentsPath = writeToolOutputFile(tempDir, filename, formatted.content);
      log.debug(`wrote ${threadBlocks.length} threads to ${commentsPath}`);

      const truncationNote = truncated
        ? ` WARNING: this PR has more review threads/comments than a single fetch returns, so the set above is INCOMPLETE — ` +
          `some threads or comments are not included. Address what's here, but do not treat the list as exhaustive.`
        : "";

      return {
        review_id: params.review_id,
        pull_number: params.pull_number,
        reviewer,
        threadCount: threadBlocks.length,
        truncated,
        commentsPath,
        toc: formatted.toc,
        instructions:
          `the file at commentsPath contains ${threadBlocks.length} review threads with full conversation history. ` +
          `comments marked with * are from the target review (${params.review_id}). ` +
          `being returned does not authorize a code change; follow the task's scope and each thread's latest request. ` +
          `the TOC shows each thread's file:line and the line number where it appears in the file. ` +
          `to read a specific thread, use: grep -A 50 "^## <file:line>" ${commentsPath} ` +
          `(replace <file:line> with the path from the TOC, e.g. "^## path/to/file.ts:42"). ` +
          `read each full thread before deciding whether it calls for a reply or a code change.` +
          truncationNote,
      };
    }),
  });
}

const ListPullRequestReviews = type({
  pull_number: type.number.describe("The pull request number to list reviews for"),
});

export function ListPullRequestReviewsTool(ctx: GitHubToolContext) {
  return tool({
    name: "list_pull_request_reviews",
    description:
      "List all reviews for a pull request. Returns all reviews including approvals, request changes, and comments. " +
      "Example: `list_pull_request_reviews({ pull_number: 1234 })`.",
    parameters: ListPullRequestReviews,
    execute: execute(async (params) => {
      const reviews = await ctx.octokit.paginate(ctx.octokit.rest.pulls.listReviews, {
        owner: ctx.repo.owner,
        repo: ctx.repo.name,
        pull_number: params.pull_number,
        headers: { accept: "application/vnd.github.full+json" },
      });

      // a bot's review is judged by who opened the pull request, looked up only if one is read
      const prAuthor = onceThreadAuthor(async () => {
        const { data } = await ctx.octokit.rest.pulls.get({
          owner: ctx.repo.owner,
          repo: ctx.repo.name,
          pull_number: params.pull_number,
        });
        return { login: data.user?.login, type: data.user?.type };
      });
      for (const review of reviews) {
        // an empty review is a thread reply wrapper: no text of the author's own
        if (!review.body) continue;
        await noteReadFrom(
          ctx,
          {
            login: review.user?.login,
            association: review.author_association,
            type: review.user?.type,
          },
          `a review of PR #${params.pull_number}`,
          prAuthor,
        );
      }

      const processedReviews = await Promise.all(
        reviews.map(async (review) => ({
          id: review.id,
          node_id: review.node_id,
          body: fenceThirdParty(
            "review body",
            review.user?.login,
            await resolveBodyAssets({
              body: review.body,
              bodyHtml: review.body_html,
              tmpdir: ctx.tmpdir,
              githubToken: ctx.githubInstallationToken,
            }),
          ),
          state: review.state,
          user: review.user?.login,
          submitted_at: review.submitted_at,
          commit_id: review.commit_id,
          html_url: review.html_url,
        })),
      );

      return {
        pull_number: params.pull_number,
        reviews: processedReviews,
        count: processedReviews.length,
      };
    }),
  });
}

export const RESOLVE_REVIEW_THREAD_MUTATION = `
mutation($threadId: ID!) {
  resolveReviewThread(input: {threadId: $threadId}) {
    thread {
      id
      isResolved
    }
  }
}
`;

// resolve a thread node id to the PR it belongs to, so resolve_review_thread can
// be scope-bound (a thread id is opaque, unlike a bare PR number).
const REVIEW_THREAD_PR_QUERY = `
query($id: ID!) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      pullRequest { number }
    }
  }
}
`;

/**
 * SECURITY: bind resolve_review_thread to the run's scoped PR (or one it
 * created). The thread id is opaque, so look up its PR first. The scope is the
 * one every other write tool uses (`isRunBound`: the triggering PR, including a
 * PR comment's, or the checked-out PR once outsider text was read); only a
 * standalone run that read none skips the check. Fails closed: a lookup that
 * errors or names no PR refuses the call, because the thread could be anywhere.
 */
async function assertThreadInScope(ctx: GitHubToolContext, threadId: string): Promise<void> {
  if (!isRunBound(ctx)) return;
  let prNumber: number | undefined;
  try {
    const lookup = await ctx.octokit.graphql<{
      node?: { pullRequest?: { number?: number } } | null;
    }>(REVIEW_THREAD_PR_QUERY, { id: threadId });
    prNumber = lookup.node?.pullRequest?.number;
  } catch (e) {
    throw new Error(
      `blocked: could not tell which pull request review thread ${threadId} belongs to (${errorMessage(e)}); refusing to resolve a thread that may be outside this run's scope.`,
    );
  }
  if (typeof prNumber !== "number") {
    throw new Error(
      `blocked: review thread ${threadId} does not belong to a pull request this run can identify; refusing to resolve it.`,
    );
  }
  assertTargetInScope(ctx, prNumber, "resolve a review thread on");
}

const ResolveReviewThread = type({
  thread_id: type.string.describe("The GraphQL node ID of the review thread to resolve"),
});

export function ResolveReviewThreadTool(ctx: GitHubToolContext) {
  return tool({
    mutates: true,
    // exempt from the generic outward-write guard because the run may read outsider text by
    // design, but a thread is closed only while no such text was read: the check is in execute.
    reach: "github-exempt",
    name: "resolve_review_thread",
    description:
      "Mark a review thread as resolved using GitHub's GraphQL API. " +
      "Only call this after addressing the review feedback, implementing fixes, testing them, and posting a reply. " +
      "Do not resolve threads that are already resolved, threads where no action was taken, or threads where you disagree with the feedback.",
    parameters: ResolveReviewThread,
    execute: execute(async (params) => {
      await assertThreadInScope(ctx, params.thread_id);
      // resolving a thread is a write the text can steer (a human reviewer's thread on a
      // "resolve conversations" branch): closed once outsider text was read
      assertNoOutsiderText(
        ctx.toolState,
        "resolve_review_thread",
        "No review thread is resolved for the rest of this run; leave it open for a maintainer.",
      );
      try {
        const response = await ctx.octokit.graphql<{
          resolveReviewThread: {
            thread: {
              id: string;
              isResolved: boolean;
            };
          };
        }>(RESOLVE_REVIEW_THREAD_MUTATION, {
          threadId: params.thread_id,
        });

        const thread = response.resolveReviewThread.thread;
        log.info(`» resolved review thread ${thread.id}`);

        return {
          thread_id: thread.id,
          is_resolved: thread.isResolved,
          success: true,
          message: "Thread resolved successfully",
        };
      } catch (error) {
        // handle common error cases gracefully
        const msg = errorMessage(error);
        const isResolved = msg.includes("already resolved") || msg.includes("isResolved");

        const message = isResolved
          ? `thread ${params.thread_id} was already resolved`
          : `failed to resolve thread ${params.thread_id}: ${msg}`;
        log.info(message);

        return {
          thread_id: params.thread_id,
          is_resolved: isResolved,
          success: isResolved,
          message,
        };
      }
    }),
  });
}
