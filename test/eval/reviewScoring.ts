/**
 * Scoring for the labelled customer-PR review eval.
 *
 * Each case in `test/eval/review-cases/` is a base/head pair with ground truth
 * written by hand, independently of the engine: which resources the PR makes
 * worse (what the scan delta must report), and which issues a good review
 * raises (scanner-backed or judgement). Two layers are scored against it:
 *
 *   - the DELTA, deterministic: every labelled resource must carry at least one
 *     introduced finding (recall), and an introduced finding on any resource the
 *     labels do not name or tolerate is a false positive (precision). Matching is
 *     by resource, not rule id, so a scanner renaming a check does not move the
 *     score.
 *   - the REVIEW, model-driven: a posted comment matches an issue when it sits in
 *     that issue's file and span (and, for a judgement, names one of its
 *     keywords). Precision is matched comments over posted comments; recall is
 *     matched issues over labelled issues. Suggestions are counted by the badge
 *     the review tool gives them.
 *
 * Pure: file access goes through the reader the caller passes in.
 */
import { parseBlocks } from "#app/mcp/terraform/hcl";

export interface LabelledIssue {
  id: string;
  kind: "scanner" | "judgement";
  file: string;
  /** the resource the issue is about; its block is the matching span */
  resource?: string;
  /** an explicit 1-based span, when the issue is not one resource */
  lines?: [number, number];
  /** a judgement comment must name one of these (case-insensitive) to match */
  keywords?: string[];
}

export interface ReviewLabels {
  description: string;
  /** resources the delta must report at least one introduced finding on */
  introduced_resources: string[];
  /** resources where an introduced finding is acceptable but not required */
  tolerated_resources?: string[];
  /** files that must carry an introduced finding OUTSIDE any resource (a
   *  provider constraint, a terraform block) — counted like a resource */
  introduced_files?: string[];
  issues: LabelledIssue[];
}

export interface Rate {
  precision: number | null;
  recall: number | null;
}

const rate = (hit: number, of: number): number | null => (of === 0 ? null : hit / of);

export interface DeltaScore extends Rate {
  falsePositives: string[];
  missed: string[];
}

/**
 * Score the introduced findings (one entry per finding). A finding with a
 * resource is judged by it; one outside any resource by its file, against
 * `introduced_files`.
 */
export function scoreDelta(
  labels: ReviewLabels,
  introduced: { resource: string | null; rule: string; file?: string }[],
): DeltaScore {
  const fileKey = (file: string) => `file:${file}`;
  const expected = new Set([
    ...labels.introduced_resources,
    ...(labels.introduced_files ?? []).map(fileKey),
  ]);
  const allowed = new Set([...expected, ...(labels.tolerated_resources ?? [])]);
  const keyOf = (f: { resource: string | null; file?: string }) =>
    f.resource ?? (f.file ? fileKey(f.file) : null);
  const falsePositives = introduced
    .filter((f) => {
      const key = keyOf(f);
      return key === null || !allowed.has(key);
    })
    .map((f) => `${f.rule} on ${f.resource ?? f.file ?? "(no resource)"}`);
  const hit = new Set(introduced.flatMap((f) => keyOf(f) ?? []));
  const missed = [...expected].filter((r) => !hit.has(r));
  return {
    precision: rate(introduced.length - falsePositives.length, introduced.length),
    recall: rate(expected.size - missed.length, expected.size),
    falsePositives,
    missed,
  };
}

export interface PostedComment {
  path: string;
  line: number;
  start_line?: number | null;
  body: string;
}

export interface ReviewScore extends Rate {
  matched: { issue: string; comment: number }[];
  /** comments that match no labelled issue */
  unmatched: number[];
  missed: string[];
  suggestions: { proven: number; unproven: number; provenRate: number | null };
}

function spanOf(
  issue: LabelledIssue,
  read: (file: string) => string | null,
): [number, number] | null {
  if (issue.lines) return issue.lines;
  if (!issue.resource) return null;
  const src = read(issue.file);
  if (src === null) return null;
  for (const block of parseBlocks(src, ["resource", "data", "module"])) {
    const [type, name] = block.labels;
    const address =
      block.keyword === "module"
        ? `module.${type}`
        : block.keyword === "data"
          ? `data.${type}.${name}`
          : `${type}.${name}`;
    if (address === issue.resource) return [block.line, block.endLine];
  }
  return null;
}

function matches(issue: LabelledIssue, c: PostedComment, span: [number, number] | null): boolean {
  if (c.path !== issue.file) return false;
  const from = c.start_line ?? c.line;
  if (span && (c.line < span[0] || from > span[1])) return false;
  if (issue.kind === "judgement" && issue.keywords?.length) {
    const body = c.body.toLowerCase();
    return issue.keywords.some((k) => body.includes(k.toLowerCase()));
  }
  return true;
}

/** Score a posted review's inline comments against the labelled issues. */
export function scoreReview(
  labels: ReviewLabels,
  comments: PostedComment[],
  readHead: (file: string) => string | null,
): ReviewScore {
  const spans = new Map(labels.issues.map((i) => [i.id, spanOf(i, readHead)]));
  const matched: ReviewScore["matched"] = [];
  const matchedComments = new Set<number>();
  const matchedIssues = new Set<string>();
  comments.forEach((c, index) => {
    for (const issue of labels.issues) {
      if (!matches(issue, c, spans.get(issue.id) ?? null)) continue;
      matched.push({ issue: issue.id, comment: index });
      matchedComments.add(index);
      matchedIssues.add(issue.id);
    }
  });
  const proven = comments.filter((c) => c.body.includes("Proven by re-scan")).length;
  const unproven = comments.filter((c) => c.body.includes("**Unproven**")).length;
  return {
    precision: rate(matchedComments.size, comments.length),
    recall: rate(matchedIssues.size, labels.issues.length),
    matched,
    unmatched: comments.flatMap((_, i) => (matchedComments.has(i) ? [] : [i])),
    missed: labels.issues.filter((i) => !matchedIssues.has(i.id)).map((i) => i.id),
    suggestions: { proven, unproven, provenRate: rate(proven, proven + unproven) },
  };
}

/** Micro-averaged precision/recall over several cases' scores. */
export function aggregate(
  scores: { tp: number; posted: number; found: number; expected: number }[],
): Rate {
  const sum = (k: "tp" | "posted" | "found" | "expected") => scores.reduce((n, s) => n + s[k], 0);
  return { precision: rate(sum("tp"), sum("posted")), recall: rate(sum("found"), sum("expected")) };
}
