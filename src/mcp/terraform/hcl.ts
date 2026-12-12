/**
 * Shared, tolerant HCL block scanning.
 *
 * Every native rule in this engine ([[writeOnly]], [[governance]], [[tfquery]],
 * and the provider-schema cross-check in [[scanners]]) needs the same primitive:
 * walk a file's `<keyword> "label" "label" { … }` blocks and read their top-level
 * arguments, without being fooled by a `}` inside a string, a commented-out brace,
 * or a heredoc body. Getting that wrong doesn't produce a parse error — it
 * produces a WRONG FINDING at a wrong line, which is the failure mode this
 * product can least afford. So there is exactly one implementation of it.
 *
 * Deliberately NOT a real HCL parser. We never evaluate expressions, resolve
 * variables, or validate syntax — `terraform validate` (the customer's own
 * binary) owns that. This reads structure only, and every consumer is written to
 * degrade to "no finding" rather than guess when the structure is unclear.
 *
 * Pure: string in, structure out. No filesystem, no subprocess.
 */

/**
 * A non-code span in HCL — a `"…"` string, a `#`/`//` line comment, a slash-star
 * block comment, or a
 * `<<EOF` heredoc — that the brace/argument scanners must skip wholesale (an
 * interpolation's `${…}`, a commented `}`, or a heredoc's `key = value` lines
 * would otherwise corrupt brace depth or fabricate an argument). Returned for a
 * span starting at `i`: `end` is the index of its LAST char (caller resumes at
 * `end + 1`), and `endsLine` is true when the span finished at a line boundary
 * (comment / heredoc — the next token begins a fresh statement). null when `i`
 * isn't the start of a non-code span.
 */
export function skipNonCode(s: string, i: number): { end: number; endsLine: boolean } | null {
  const ch = s[i];
  // double-quoted string (with `\` escapes). Ends mid-line.
  if (ch === '"') {
    let j = i + 1;
    while (j < s.length && s[j] !== '"') {
      if (s[j] === "\\") j++;
      j++;
    }
    return { end: j, endsLine: false };
  }
  // heredoc body (`<<EOF` / `<<-EOF` / `<<~EOF`) — arbitrary text.
  if (ch === "<" && s[i + 1] === "<") {
    const m = /^<<[-~]?([A-Za-z_][A-Za-z0-9_]*)/.exec(s.slice(i, i + 80));
    if (m) {
      const delim = m[1];
      const openNl = s.indexOf("\n", i);
      if (openNl === -1) return { end: s.length - 1, endsLine: true };
      // the closing delimiter sits alone on its own line (optionally indented).
      const closeRe = new RegExp(`\\n[ \\t]*${delim}[ \\t]*(?=\\n|$)`);
      const cm = closeRe.exec(s.slice(openNl));
      const end = cm ? openNl + cm.index + cm[0].length - 1 : s.length - 1;
      return { end, endsLine: true };
    }
  }
  // `#` or `//` line comment.
  if (ch === "#" || (ch === "/" && s[i + 1] === "/")) {
    const nl = s.indexOf("\n", i);
    return { end: nl === -1 ? s.length - 1 : nl, endsLine: true };
  }
  // `/* … */` block comment. HCL2 has these, and this scanner used not to know
  // it — so a `}` inside one was counted as a real brace and every consumer
  // (writeOnly, governance, tfquery, the provider-schema cross-check) closed the
  // block early, at the wrong line. `endsLine` is false because a block comment
  // can end mid-statement (`foo = /* why */ "x"`); one that ends at a line
  // boundary is handled by the caller's own newline branch. The cost is that a
  // block comment OPENING a line hides the argument after it on that same line
  // (`/* note */ foo = 1`) — a missed finding, never a wrong one, which is the
  // direction this module degrades in everywhere else.
  if (ch === "/" && s[i + 1] === "*") {
    const close = s.indexOf("*/", i + 2);
    // unterminated: the rest of the file is comment, which is what HCL does too.
    return { end: close === -1 ? s.length - 1 : close + 1, endsLine: false };
  }
  return null;
}

/**
 * Where a comment or heredoc starting at `i` ends — for the rules that must SKIP
 * comments and heredocs while still INSPECTING strings.
 *
 * [[skipNonCode]] cannot serve them: it swallows `"…"` strings too, and a string
 * is the very thing [[findRedundantInterpolations]] and [[hoistableLiterals]]
 * are looking at. That difference is load-bearing, but the comment/heredoc half
 * is not — it was copied verbatim into both rules, so a heredoc-delimiter fix
 * had to be made in three places and silently wasn't.
 *
 * Returns the index a `for (let i = …; i++)` loop should assign to `i`, so the
 * increment lands on the first character after the span; `s.length` therefore
 * ends the scan, which is what an unterminated comment or heredoc means. null
 * when `i` does not start one.
 */
export function commentOrHeredocEnd(s: string, i: number): number | null {
  const ch = s[i];
  if (ch === "#" || (ch === "/" && s[i + 1] === "/")) {
    const nl = s.indexOf("\n", i);
    return nl === -1 ? s.length : nl;
  }
  if (ch === "/" && s[i + 1] === "*") {
    const close = s.indexOf("*/", i + 2);
    return close === -1 ? s.length : close + 1;
  }
  if (ch === "<" && s[i + 1] === "<") {
    const m = /^<<[-~]?([A-Za-z_][A-Za-z0-9_]*)/.exec(s.slice(i, i + 80));
    if (m) {
      const openNl = s.indexOf("\n", i);
      if (openNl === -1) return s.length;
      // the closing delimiter sits alone on its own line (optionally indented).
      const cm = new RegExp(`\\n[ \\t]*${m[1]}[ \\t]*(?=\\n|$)`).exec(s.slice(openNl));
      return cm ? openNl + cm.index + cm[0].length - 1 : s.length;
    }
  }
  return null;
}

/**
 * `hcl` with every comment and heredoc body blanked to spaces, newlines kept, so
 * each offset and line number is unchanged. Strings are left as they are (a block
 * header's labels are strings). A reader that finds block HEADERS with a line-start
 * regex runs it over this, so a `resource` written inside a comment or a heredoc is
 * not a declaration, and `/* note *\/ resource "x" "y" {}` on one line is one.
 */
export function maskNonCode(hcl: string): string {
  if (!/[#/<]/.test(hcl)) return hcl;
  let out = "";
  let last = 0;
  for (let i = 0; i < hcl.length; i++) {
    if (hcl[i] === '"') {
      i = stringEnd(hcl, i);
      continue;
    }
    const end = commentOrHeredocEnd(hcl, i);
    if (end === null) continue;
    const stop = Math.min(end, hcl.length - 1);
    out += hcl.slice(last, i) + hcl.slice(i, stop + 1).replace(/[^\n]/g, " ");
    last = stop + 1;
    i = stop;
  }
  return out + hcl.slice(last);
}

/**
 * Brace-match from an opening `{` at `open`; returns the inner text + end index
 * (the matching `}`), string/comment/heredoc-aware so interpolation braces, a
 * commented `}`, or a heredoc body don't fool it. null when the block never
 * closes (a truncated or malformed file) — callers stop rather than guess.
 */
export function matchBraceBody(hcl: string, open: number): { text: string; end: number } | null {
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < hcl.length; i++) {
    const span = skipNonCode(hcl, i);
    if (span) {
      i = span.end;
      continue;
    }
    const ch = hcl[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        // Charged from the span, not by counting as we go: a `++` per character
        // would be paid by the loop this number exists to measure.
        parseStats.bracesWalked += i - open + 1;
        return { text: hcl.slice(open + 1, i), end: i };
      }
    }
  }
  parseStats.bracesWalked += hcl.length - open;
  return null;
}

/** 1-based line number of `index` in `hcl`. */
export function lineOf(hcl: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < hcl.length; i++) if (hcl[i] === "\n") line++;
  return line;
}

/**
 * `lineOf` for a file that is asked MANY times — one O(n) pass up front, then
 * O(log n) per lookup, instead of O(n) per lookup.
 *
 * The distinction matters at estate scale rather than in the abstract. A rule
 * that reports a line per site (`repeated-literal` above all — every string in
 * value position is a site) calls `lineOf` once per site, and each of those
 * calls rescans the file from index 0. That is O(n·sites), which on a generated
 * or vendored `.tf` of a few thousand declarations is seconds of wall-clock
 * inside a scan that should be milliseconds. Same answers, same order; only the
 * cost changes.
 *
 * Prefer `lineOf` for a handful of lookups — building the index is not free, and
 * a rule that reports one anchor per file has nothing to amortise it over.
 */
export interface LineMap {
  /** 1-based line number of `index`. */
  lineAt(index: number): number;
}

export function createLineMap(hcl: string): LineMap {
  // starts[k] is the index of the first character of line k+1, so the line for
  // an index is the position of the last start at or below it.
  const starts: number[] = [0];
  for (let i = 0; i < hcl.length; i++) if (hcl[i] === "\n") starts.push(i + 1);
  return {
    lineAt(index: number): number {
      // clamp so the contract matches `lineOf`, which treats an out-of-range
      // index as the end of the file rather than throwing.
      const target = Math.min(Math.max(index, 0), hcl.length);
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid]! <= target) lo = mid;
        else hi = mid - 1;
      }
      return lo + 1;
    },
  };
}

/**
 * The last non-whitespace character before `index`, or "" at the start of the
 * file.
 *
 * Shared because two rules decide what a `{` or a `"` MEANS by looking at what
 * precedes it — a brace after `=` opens an object literal, one after a block
 * header opens a body; a string after `=`/`(`/`,`/`[` is a value, anywhere else
 * it is a name. Two copies of that test would be two places for the answer to
 * drift.
 */
export function precedingChar(hcl: string, index: number): string {
  for (let i = index - 1; i >= 0; i--) {
    const ch = hcl[i]!;
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") return ch;
  }
  return "";
}

/**
 * The index of the closing quote of the string literal opening at `openQuote`,
 * escape-aware. Interpolations are NOT descended into — a caller that cares
 * rejects an interpolated literal wholesale, so there is nothing to gain from
 * parsing its inside. Falls back to the last index when the string never closes
 * (a truncated file), which keeps the caller's scan advancing rather than
 * looping.
 */
export function stringEnd(hcl: string, openQuote: number): number {
  for (let i = openQuote + 1; i < hcl.length; i++) {
    const ch = hcl[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === '"') return i;
  }
  return hcl.length - 1;
}

/** A top-level block (`resource "aws_s3_bucket" "b" { … }`) with its source span. */
export interface HclBlock {
  /** the block keyword — `resource`, `action`, `list`, … */
  keyword: string;
  /** the quoted labels after the keyword, in order. */
  labels: string[];
  /** the block's inner text (between the braces). */
  body: string;
  /** 1-based line of the block header. */
  line: number;
  /** 1-based line of the body's opening `{`. Body-relative lines add to this
   *  (`absolute = bodyLine + bodyRelativeLine - 1`), so a caller never needs a
   *  second `lineOf` scan to place an assignment. */
  bodyLine: number;
  /** 1-based line of the matching `}` — the block's last line. */
  endLine: number;
  /** index in `hcl` of the header's first char. */
  start: number;
  /** index in `hcl` of the body's opening `{`. */
  bodyStart: number;
  /** index in `hcl` of the matching `}`. */
  end: number;
}

/**
 * Every TOP-LEVEL block in `hcl` whose keyword is in `keywords`.
 *
 * Anchored to a line start so a `resource` mentioned inside a string or a nested
 * body can't be mistaken for a declaration, and each match resumes past the
 * block's closing brace so nested blocks of the same keyword are never
 * double-reported. A block that doesn't close terminates the scan (see
 * `matchBraceBody`) — an unparseable tail yields fewer findings, never wrong ones.
 *
 * Line numbers are counted forward as the scan advances rather than by rescanning
 * from the start of the file for each one. Matches arrive in increasing index
 * order, so this is exact — and it keeps a file with many blocks linear instead of
 * quadratic, which matters on the monorepos this walks 2000 files of.
 */
/**
 * Memo for [[parseBlocks]], keyed on the TEXT and the keyword set.
 *
 * WHY. The native pack runs nine scanners over one tree, and they ask the same
 * questions of the same text: `resource` blocks are parsed five times per file
 * (dialect, both governance rules, write-only, s3-split), `terraform` twice,
 * `action` twice, and the `lifecycle` body inside every resource three times.
 * That is not a redundancy any one scanner can see — each is written against a
 * file's text and is right to be — so it is removed here, at the only place
 * that can observe it, rather than by rewriting nine call shapes into one.
 *
 * WHY IT IS SAFE. `parseBlocks` is pure: the same text and the same keywords
 * always yield the same blocks, and strings are immutable, so a cache keyed on
 * content cannot go stale. An edited file is a DIFFERENT string, which misses —
 * the same self-invalidation the scanner cache relies on one layer up. Callers
 * never mutate the result (every one iterates or maps), so the array is handed
 * back as-is rather than copied; copying would give back the allocation this
 * exists to avoid.
 *
 * THE CASCADE is the point. A hit returns the same `body` string INSTANCES, so
 * the nested `parseBlocks(resource.body, ["lifecycle"])` that follows hits too.
 * One memo at the top collapses the whole tree of repeated sub-parses.
 *
 * BOUNDED, AND DEGRADING TO THE STATUS QUO. The budget is a character count,
 * charged per distinct text, evicted least-recently-used. Above it the scan
 * loops over a working set larger than the cache and simply stops hitting —
 * which is exactly today's behaviour, at a memory ceiling today does not have.
 * So the worst case is no slower than no cache at all, and the ceiling holds
 * however long the agent works.
 */
const PARSE_CACHE_MAX_CHARS = 24 * 1024 * 1024;

/**
 * What one cached block is charged against the budget, in char-equivalents.
 *
 * A block's `body` is a slice, which V8 keeps as a VIEW on the text already
 * charged — so charging its length would double-count the one thing that is
 * actually shared. What is not shared is the block object itself and its label
 * array: roughly a hundred bytes of header, nine fields and a small array,
 * which at two bytes per char-equivalent is the constant below. It is an
 * estimate and does not need to be exact; it needs to be non-zero, because a
 * budget that counts only text under-reports a resource-dense tree by an order
 * of magnitude and turns the ceiling into a number that does not hold.
 */
const BLOCK_CHARS = 64;

// text -> { parses by keyword set, chars charged }. Two levels rather than one
// composite key because a composite would have to concatenate the whole file on
// every lookup and re-hash it; keying the outer map on the text itself lets V8
// reuse the hash it already cached on that string instance.
interface ParseCacheEntry {
  byKeyword: Map<string, HclBlock[]>;
  /** the text's line index, built at most once — see [[lineMapFor]]. */
  lineMap?: LineMap;
  /** everything this text is charged for — its own length plus its blocks. */
  chars: number;
}
const parseCache = new Map<string, ParseCacheEntry>();
let parseCacheChars = 0;

/**
 * EVICTION IS INSERTION-ORDER, NOT LEAST-RECENTLY-USED, AND THAT IS THE FASTER
 * CHOICE HERE.
 *
 * LRU wants a hit to move its key to the end of the map, which costs a `delete`
 * plus a `set` on top of the `get` — three hashes of the key instead of one. The
 * key is a whole file (or a whole block body), so those are not cheap hashes: at
 * an 81% hit rate this reordering measured as the single largest cost in the
 * native scan, above every rule in the pack and an order of magnitude above the
 * brace matcher it exists to spare.
 *
 * And it was buying almost nothing. The budget only binds on an estate larger
 * than the cache, and there the access pattern is a scanner looping over every
 * file in turn — the worst case for LRU, which evicts precisely the entries about
 * to be wanted again. Insertion order is no worse on that pattern and free on
 * every other, so the ordering work is not done at all.
 */
function cacheGet(hcl: string, alternation: string): HclBlock[] | undefined {
  return parseCache.get(hcl)?.byKeyword.get(alternation);
}

function cacheSet(hcl: string, alternation: string, blocks: HclBlock[]): void {
  let entry = parseCache.get(hcl);
  if (!entry) {
    entry = { byKeyword: new Map(), chars: hcl.length };
    parseCacheChars += hcl.length;
    parseCache.set(hcl, entry);
  }
  entry.byKeyword.set(alternation, blocks);
  const added = blocks.length * BLOCK_CHARS;
  entry.chars += added;
  parseCacheChars += added;
  evictToBudget(hcl);
}

/** Evict oldest-first until the ceiling holds. `keep` is never the victim: it is
 *  the text the caller is about to read, and evicting it would make an oversize
 *  file cost a parse AND an eviction sweep on every call. */
function evictToBudget(keep: string): void {
  while (parseCacheChars > PARSE_CACHE_MAX_CHARS) {
    const oldest = parseCache.entries().next();
    if (oldest.done || oldest.value[0] === keep) break;
    parseCache.delete(oldest.value[0]);
    parseCacheChars -= oldest.value[1].chars;
  }
}

/**
 * The line index for `hcl`, built once per text and shared.
 *
 * Same answers as `createLineMap`, which it calls; the difference is that seven
 * consumers of one file no longer each pay the O(n) newline pass. A scan asks
 * for line numbers from five block passes plus the two normalisation rules, and
 * before this they were seven independent walks of the same characters — about a
 * seventh of the native scan spent counting the same newlines over and over.
 *
 * Keyed and evicted with the block memo, on the same budget, because it is the
 * same fact about the same text: an edited file is a different string and gets a
 * different index.
 */
export function lineMapFor(hcl: string): LineMap {
  let entry = parseCache.get(hcl);
  if (!entry) {
    entry = { byKeyword: new Map(), chars: hcl.length };
    parseCacheChars += hcl.length;
    parseCache.set(hcl, entry);
  }
  if (!entry.lineMap) {
    entry.lineMap = createLineMap(hcl);
    // the index is one number per line; charge it so the ceiling stays honest.
    const added = Math.ceil(hcl.length / 8);
    entry.chars += added;
    parseCacheChars += added;
    evictToBudget(hcl);
  }
  return entry.lineMap;
}

/** Drop the parse memo. For tests that assert on parse COUNT, and for a caller
 *  that wants the retained text released before doing something memory-hungry. */
export function clearHclParseCache(): void {
  parseCache.clear();
  parseCacheChars = 0;
}

/**
 * How much text the scanners actually walked, and how much the memo spared them.
 *
 * WHY THIS IS EXPORTED RATHER THAN INFERRED FROM A CLOCK. The property worth
 * defending here is "the native pack does not walk the tree N times over", and a
 * stopwatch is a terrible instrument for it: wall-clock on a loaded CI runner
 * varies by more than the regression would, so a timing test either flakes or is
 * set so loose it catches nothing. A COUNT is exact, reproducible on any machine,
 * and fails on the thing that actually matters — a new scanner quietly adding a
 * sixth pass over every file, which no other test in this repo would notice.
 *
 * `charsParsed` is the honest measure of work: `parseBlocks` is dominated by
 * `matchBraceBody`'s character walk, so characters WALKED tracks cost far better
 * than calls made (a call that hits on a 40-char body and one that misses on a
 * 40 KB file are not the same event).
 */
export interface HclParseStats {
  /** calls the memo answered without touching the text. */
  hits: number;
  /** calls that had to walk the text. */
  misses: number;
  /** characters walked by those misses — the work the memo could not remove. */
  charsParsed: number;
  /**
   * Characters stepped through by `matchBraceBody`, the innermost loop.
   *
   * The truest cost signal of the three. `charsParsed` counts text HANDED to the
   * parser, but a keyword the file barely uses costs a fast regex sweep and
   * almost no brace matching, while `resource` costs a character-by-character
   * walk of every body. Two passes with equal `charsParsed` can differ several
   * fold in real work, and this is the number that tells them apart.
   */
  bracesWalked: number;
}

const parseStats: HclParseStats = { hits: 0, misses: 0, charsParsed: 0, bracesWalked: 0 };

/** A snapshot of the counters. Copied, so a caller holding one across a scan
 *  sees the numbers as they were when it asked. */
export function hclParseStats(): HclParseStats {
  return { ...parseStats };
}

/** Zero the counters. Independent of {@link clearHclParseCache} on purpose: a
 *  test that wants to measure a COLD scan needs both, and one measuring reuse
 *  across scans needs only this. */
export function resetHclParseStats(): void {
  parseStats.hits = 0;
  parseStats.misses = 0;
  parseStats.charsParsed = 0;
  parseStats.bracesWalked = 0;
}

/**
 * The address a `resource`, `data` or `module` block declares: `type.name`,
 * `data.type.name` or `module.name`; null for another block, or one missing a
 * label. The one spelling every caller compares, so a finding's site and a
 * file's declared addresses cannot drift apart.
 */
export function blockAddress(block: Pick<HclBlock, "keyword" | "labels">): string | null {
  const [first, second] = block.labels;
  if (block.keyword === "module") return first ? `module.${first}` : null;
  if (block.keyword !== "resource" && block.keyword !== "data") return null;
  if (!first || !second) return null;
  return block.keyword === "data" ? `data.${first}.${second}` : `${first}.${second}`;
}

export function parseBlocks(hcl: string, keywords: readonly string[]): HclBlock[] {
  if (keywords.length === 0) return [];
  const alternation = keywords.join("|");
  const cached = cacheGet(hcl, alternation);
  if (cached) {
    parseStats.hits++;
    return cached;
  }
  parseStats.misses++;
  parseStats.charsParsed += hcl.length;
  const out = parseBlocksUncached(hcl, alternation);
  cacheSet(hcl, alternation, out);
  return out;
}

/**
 * One block label: a quoted string or, as the HCL grammar also allows, a bare
 * identifier — `resource aws_vpc main {` is the same block as
 * `resource "aws_vpc" "main" {`, and pre-0.12 code is full of it. A reader that
 * knew only the quoted form saw none of those resources, so a proof read a
 * `terraform fmt` that quoted them as resources being ADDED.
 */
export const BLOCK_LABEL = String.raw`(?:"[^"\n]*"|[A-Za-z_][A-Za-z0-9_-]*)`;

/** a label as written, without its quotes. */
export function unquoteLabel(label: string): string {
  return label.startsWith('"') ? label.slice(1, -1) : label;
}

/** a `resource <type> <name> {` header in either label style; groups 1 and 2
 *  are the labels as written ({@link unquoteLabel}). */
export const RESOURCE_HEADER = String.raw`(?:^|\n)\s*resource\s+(${BLOCK_LABEL})\s+(${BLOCK_LABEL})\s*\{`;

/** a `module <name> {` header in either label style; group 1 is the label as written. */
export const MODULE_HEADER = String.raw`(?:^|\n)\s*module\s+(${BLOCK_LABEL})\s*\{`;

function parseBlocksUncached(hcl: string, alternation: string): HclBlock[] {
  const out: HclBlock[] = [];
  const re = new RegExp(
    `(?:^|\\n)[ \\t]*(${alternation})((?:[ \\t]+${BLOCK_LABEL})*)[ \\t]*\\{`,
    "g",
  );
  const labelRe = new RegExp(BLOCK_LABEL, "g");

  // The shared index rather than a forward counter of this pass's own: five
  // passes over one file used to walk its newlines five times over, and the
  // normalisation rules a sixth and seventh. Same numbers, counted once.
  const { lineAt } = lineMapFor(hcl);
  // headers are found in the masked text (same offsets): a block written inside a comment or a
  // heredoc is not a declaration, and one after `/* … */` on its own line is
  const code = maskNonCode(hcl);

  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((m = re.exec(code)) !== null) {
    const keyword = m[1] ?? "";
    const labels = [...(m[2] ?? "").matchAll(labelRe)].map((l) => unquoteLabel(l[0]));
    const bodyStart = m.index + m[0].length - 1; // the `{` the header ends on
    const body = matchBraceBody(hcl, bodyStart);
    if (!body) break;
    const start = m.index + (hcl[m.index] === "\n" ? 1 : 0);
    out.push({
      keyword,
      labels,
      body: body.text,
      line: lineAt(start),
      bodyLine: lineAt(bodyStart),
      endLine: lineAt(body.end),
      start,
      bodyStart,
      end: body.end,
    });
    re.lastIndex = body.end + 1;
  }
  return out;
}

/** One `name = <value>` assignment found at the top level of a block body. */
export interface HclAssignment {
  name: string;
  /** the raw right-hand side, trimmed — an expression, not an evaluated value. */
  value: string;
  /** 1-based line of the assignment, RELATIVE TO THE BODY text. */
  bodyLine: number;
}

/**
 * One top-level entry of a block body: an attribute, a nested block, or a
 * `dynamic` block's generated label.
 *
 * The three walkers that used to answer this question separately —
 * `topLevelAssignments` here, `topLevelArgNames` in [[resources]], and the
 * bracket tracking each did inline — differed only in what they threw away.
 * One walker, three views.
 */
export interface HclEntry {
  /** the attribute name, the nested block's keyword, or a `dynamic` block's
   *  label (`dynamic "ingress"` reports `ingress`). */
  name: string;
  kind: "attr" | "block" | "dynamic";
  /**
   * `attr`: the raw right-hand side, trimmed, spanning as many lines as the
   * value actually occupies. `block`: the block's inner text. `dynamic`: null —
   * a dynamic block's body describes generation, not a value.
   */
  value: string | null;
  /** 1-based line of the entry, RELATIVE TO THE BODY text. */
  bodyLine: number;
  /**
   * False when the entry's brackets never closed — a truncated or malformed
   * body. The value is then whatever was readable, and a caller that cannot act
   * on a partial value should decline rather than use it.
   */
  complete: boolean;
}

/**
 * The end of a value starting at `from`, and whether it closed cleanly.
 *
 * ONE RULE, applied uniformly: track `{`/`[`/`(` depth, skip strings, comments
 * and heredocs wholesale, and stop at the first newline seen at depth 0. That
 * single rule covers every shape without a case per shape — a bare
 * `"literal"`, a multi-line `{ … }` object, a `[ … ]` list, a
 * `merge(\n …\n)` call whose parenthesis is what spans the lines, and a
 * heredoc whose body is arbitrary text.
 */
function valueEnd(body: string, from: number): { end: number; complete: boolean } {
  let depth = 0;
  for (let i = from; i < body.length; i++) {
    const span = skipNonCode(body, i);
    if (span) {
      // A COMMENT ends the value at depth 0 (inside brackets it annotates one
      // element and the value continues). A HEREDOC is the opposite: it IS the
      // value, however many lines it runs to. `skipNonCode` reports both as
      // `endsLine`, so they are told apart here by what actually opened.
      const isComment = body[i] === "#" || (body[i] === "/" && body[i + 1] === "/");
      if (isComment && depth === 0) return { end: i - 1, complete: true };
      i = span.end;
      continue;
    }
    const ch = body[i];
    if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") depth--;
    else if (ch === "\n" && depth <= 0) return { end: i - 1, complete: depth === 0 };
  }
  return { end: body.length - 1, complete: depth === 0 };
}

/**
 * Every top-level entry of a block body, string/comment/heredoc-aware and
 * depth-0 only (a `password` inside a nested block belongs to that block, not
 * this one).
 *
 * Unlike [[topLevelAssignments]], which this backs, an attribute's value is
 * captured in FULL however many lines it spans — which is what lets a caller
 * compare `tags = {\n Env = "dev"\n}` between two trees instead of comparing
 * the string `"{"` with itself.
 */
export function topLevelEntries(body: string): HclEntry[] {
  const out: HclEntry[] = [];
  let depth = 0;
  let atStmtStart = true;
  for (let i = 0; i < body.length; i++) {
    const span = skipNonCode(body, i);
    if (span) {
      i = span.end;
      atStmtStart = span.endsLine;
      continue;
    }
    const ch = body[i] as string;
    if (ch === "{" || ch === "[" || ch === "(") {
      if (ch === "{") depth++;
      atStmtStart = false;
      continue;
    }
    if (ch === "}" || ch === "]" || ch === ")") {
      if (ch === "}") depth--;
      atStmtStart = false;
      continue;
    }
    if (ch === "\n") {
      atStmtStart = true;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") continue;
    if (depth === 0 && atStmtStart && /[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < body.length && /[A-Za-z0-9_-]/.test(body[j] as string)) j++;
      const name = body.slice(i, j);
      let k = j;
      while (k < body.length && (body[k] === " " || body[k] === "\t")) k++;
      const bodyLine = lineOf(body, i);
      // `=` but not `==` — an equality inside a bare expression is not an assignment.
      if (body[k] === "=" && body[k + 1] !== "=") {
        const span2 = valueEnd(body, k + 1);
        out.push({
          name,
          kind: "attr",
          value: body.slice(k + 1, span2.end + 1).trim(),
          bodyLine,
          complete: span2.complete,
        });
        i = span2.end;
        atStmtStart = false;
        continue;
      }
      if (body[k] === "{") {
        const matched = matchBraceBody(body, k);
        out.push({
          name,
          kind: "block",
          value: matched?.text ?? body.slice(k + 1),
          bodyLine,
          complete: matched !== null,
        });
        // depth is left alone: the whole block is consumed here, so the walker
        // resumes AFTER it rather than counting its way back out.
        i = matched ? matched.end : body.length;
        atStmtStart = false;
        continue;
      }
      if (body[k] === '"' && name === "dynamic") {
        const labelEnd = body.indexOf('"', k + 1);
        if (labelEnd !== -1) {
          out.push({
            name: body.slice(k + 1, labelEnd),
            kind: "dynamic",
            value: null,
            bodyLine,
            complete: true,
          });
        }
      }
      i = j - 1;
      atStmtStart = false;
      continue;
    }
    atStmtStart = false;
  }
  return out;
}

/**
 * Top-level `name = value` assignments in a block body, string/comment/heredoc-
 * aware and depth-0 only (a `password` inside a nested block belongs to that
 * block, not this one). Nested BLOCKS are ignored here — use `parseBlocks` on the
 * body for those.
 *
 * The value is captured raw to the end of its line, which is right for the
 * single-line assignments every rule here inspects (`password = var.x`,
 * `prevent_destroy = true`). A multi-line value (a list or object literal
 * spanning lines) is captured only as far as its first line; no rule asserts on
 * such a value, and each is written to skip what it cannot read.
 */
export function topLevelAssignments(body: string): HclAssignment[] {
  const out: HclAssignment[] = [];
  for (const entry of topLevelEntries(body)) {
    if (entry.kind !== "attr" || entry.value === null) continue;
    // FIRST LINE ONLY, preserving this function's long-standing contract (see
    // the note above). [[topLevelEntries]] now reads the whole value, but every
    // rule built on this one was written against the truncated form and asserts
    // on single-line values; widening it here would change seven rules at once.
    // A caller that wants the full value calls the entries walker directly.
    const nl = entry.value.indexOf("\n");
    out.push({
      name: entry.name,
      value: (nl === -1 ? entry.value : entry.value.slice(0, nl)).trim(),
      bodyLine: entry.bodyLine,
    });
  }
  return out;
}

/**
 * Strip a trailing `# …` / `// …` comment from a captured right-hand side.
 *
 * Deliberately handles ONLY strings and comments, not the full `skipNonCode` set:
 * a heredoc opener (`<<EOF`) is part of the value, and treating it as a span to
 * stop at would silently truncate the value to the empty string — which then
 * flows into a proposed edit as `password_wo = ` and produces a broken rewrite.
 */
export function stripTrailingComment(value: string): string {
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '"') {
      const span = skipNonCode(value, i);
      if (span) i = span.end;
      continue;
    }
    if (ch === "#" || (ch === "/" && value[i + 1] === "/")) return value.slice(0, i).trim();
  }
  return value.trim();
}

/** True when a right-hand side is a bare quoted string LITERAL with no
 *  interpolation — i.e. the value is written into the config, not referenced. */
export function isStringLiteral(value: string): boolean {
  const v = stripTrailingComment(value);
  if (v.length < 2 || !v.startsWith('"') || !v.endsWith('"')) return false;
  // one span only: the closing quote must be the last character.
  const span = skipNonCode(v, 0);
  if (!span || span.end !== v.length - 1) return false;
  return !/\$\{/.test(v);
}
