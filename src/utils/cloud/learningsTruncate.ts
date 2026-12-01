/**
 * pure string helpers for capping and line-boundary-truncating the
 * `Repo.learnings` body. lives in its own module (vs alongside
 * `learnings.ts`) so the proprietary root app can re-export it through
 * `src/internal/index.ts` without dragging the entire MCP type graph
 * along — `learnings.ts` imports `ToolContext` for its runtime helpers,
 * and pulling that into the SDK-facing `internal` barrel expands the
 * type graph reachable from root `tsc` and `cf-worker-indexing` to every
 * tool module under `src/mcp/`. keeping these helpers MCP-free is the
 * cheap structural fix.
 *
 * see `src/utils/cloud/learnings.ts` for the full learnings-file lifecycle.
 */

/** maximum size of `Repo.learnings` body in chars. action truncates the
 * read-back BEFORE the PATCH to avoid sending an oversized payload; the
 * server applies the same truncation as a defense-in-depth backstop (any
 * caller that misses the client-side step would otherwise persist a
 * mid-line tail, breaking the next-run TOC parse).
 *
 * raised from 10k → 100k once the TOC affordance landed: with line-range
 * reads via the server-parsed TOC the agent doesn't ingest the whole
 * file, so the cap is governed by curation discipline rather than a
 * tight byte ceiling. 100k holds ~400-500 short bullets. */
export const MAX_LEARNINGS_LENGTH = 100_000;

/** truncate at the last newline boundary before `cap` so we don't leave
 * a partial line at the tail (a half-truncated `## Headi` confuses the
 * server's next-seed TOC parse and shrinks visible structure). falls
 * back to a hard `slice` when the line boundary would discard a large
 * run of content — i.e. when the tail of `head` is one giant line (rare:
 * minified pastes, fenced log dumps). losing a partial last line is
 * preferable to losing kilobytes of body. */
const TRUNCATION_LINE_BOUNDARY_TOLERANCE = 4096;
export function truncateAtLineBoundary(body: string, cap: number): string {
  if (body.length <= cap) return body;
  const head = body.slice(0, cap);
  const lastNewline = head.lastIndexOf("\n");
  if (lastNewline <= 0) return head;
  if (cap - lastNewline > TRUNCATION_LINE_BOUNDARY_TOLERANCE) return head;
  return head.slice(0, lastNewline);
}

/** size above which the reflection turn is told to shrink the file before it adds
 * anything. well under {@link MAX_LEARNINGS_LENGTH}: the hard cap is a backstop for
 * a payload, this is the size at which a future run has stopped reading the file
 * and started skimming it. */
export const LEARNINGS_SHRINK_BUDGET = 50_000;

/**
 * cap a learnings body without throwing away what this run just wrote. a plain
 * tail cut ({@link truncateAtLineBoundary}) removes the END of the file, which is
 * exactly where a run appends, so an over-cap file lost the run's own additions
 * and kept the oldest text. here the lines that were already in the `seed` give
 * way first, last to first, until the body fits; new lines and headings stay, so
 * the file keeps its structure. when the run's own text alone exceeds the cap
 * there is nothing older left to drop and it falls back to the tail cut.
 */
export function truncateKeepingNew(body: string, cap: number, seed: string): string {
  if (body.length <= cap) return body;
  const seeded = new Set(seed.split("\n").map((line) => line.trim()));
  const lines = body.split("\n");
  const droppable = (line: string): boolean => {
    const t = line.trim();
    return t !== "" && !t.startsWith("#") && seeded.has(t);
  };
  let length = body.length;
  const dropped = new Set<number>();
  for (let i = lines.length - 1; i >= 0 && length > cap; i--) {
    if (!droppable(lines[i] as string)) continue;
    dropped.add(i);
    length -= (lines[i] as string).length + 1;
  }
  if (length > cap) return truncateAtLineBoundary(body, cap);
  return lines.filter((_, i) => !dropped.has(i)).join("\n");
}
