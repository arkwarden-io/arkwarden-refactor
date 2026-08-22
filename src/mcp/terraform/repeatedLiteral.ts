/**
 * M-D rule 5 — a string literal repeated often enough in one module that it
 * should be a `local`.
 *
 * The value of hoisting is not tidiness, it is that the repetitions stop being
 * independent: a region, an account id or a naming prefix written out six times
 * gets changed in five of them, and the sixth is a silent defect no scanner
 * looks for. A `local` makes the sixth impossible.
 *
 * WHAT COUNTS AS A REPETITION, and why the answer is narrower than "the same
 * string twice". Three exclusions carry all the weight:
 *
 *   1. **Block labels are not values.** `resource "aws_s3_bucket" "a"` and
 *      `resource "aws_s3_bucket" "b"` repeat `"aws_s3_bucket"` in every repo on
 *      earth, and it is not a constant — it is the type. Only strings in VALUE
 *      position count: the right-hand side of an assignment, an element of a
 *      list, an argument to a call. A map KEY does not count either, for the
 *      same reason a label does not.
 *
 *   2. **Nothing inside `terraform { }`.** `required_version`,
 *      `required_providers` and `backend` forbid expressions entirely —
 *      Terraform rejects `version = local.aws_version` outright. Proposing a
 *      local there does not produce worse style, it produces a configuration
 *      that does not load. This is a correctness exclusion, not a taste one.
 *
 *   3. **Nothing with an interpolation in it.** `"${var.env}-data"` is already
 *      an expression; what repeats is the template, and the fix for that is a
 *      local holding the template, which is the same string again.
 *
 * SCOPED PER DIRECTORY, because that is the scope a `local` has. A value
 * repeated once in each of twelve environment roots is twelve separate
 * one-shot values, not a repetition — hoisting across roots needs a shared
 * module or a variable, which is a different and much larger suggestion than
 * this rule is entitled to make.
 *
 * The threshold is a parameter rather than a constant. Three is the default and
 * is deliberately not two: a pair of matching strings is as often a coincidence
 * as a constant, and a rule that fires on every coincidence is one people turn
 * off.
 */

import { groupFilesByDir } from "#app/mcp/roots";
import { createLineMap, precedingChar, stringEnd } from "#app/mcp/terraform/hcl";
import { BAND_SEVERITY, NATIVE_SOURCE, REPEATED_LITERAL } from "#app/mcp/terraform/nativeRules";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";
import { pushInto } from "#app/utils/collect";

/**
 * How many times a literal must appear in one directory before it is reported.
 *
 * Not 2. Two matching strings are as likely to be a coincidence as a constant,
 * and a rule that fires on coincidences is a rule people switch off — which
 * costs more than the findings it would have made.
 */
export const DEFAULT_REPEAT_THRESHOLD = 3;

/** Literals never worth hoisting whatever their count. */
const NEVER_HOIST: ReadonlySet<string> = new Set(["true", "false", "null", "", "-", "/", "*"]);

/**
 * Shortest literal worth a local. A one- or two-character string costs more to
 * read as `local.x` than it does written out.
 */
const MIN_LENGTH = 3;

export interface LiteralOccurrence {
  file: string;
  line: number;
}

export interface RepeatedLiteral {
  /** repo-relative dir, "" for the top level. */
  dir: string;
  /** the literal's text, without quotes. */
  value: string;
  occurrences: LiteralOccurrence[];
}

/**
 * A string in VALUE position: the right-hand side of an assignment, a list
 * element, or a call argument.
 *
 * `=` covers `region = "eu-west-2"` and a map entry's value. `[` and `,` cover
 * list elements and further call arguments. `(` covers the first argument.
 * Everything else — an identifier, another string, `{` — is a block label or a
 * map key, which are names rather than values.
 */
function inValuePosition(hcl: string, index: number): boolean {
  const prev = precedingChar(hcl, index);
  return prev === "=" || prev === "[" || prev === "," || prev === "(";
}

/**
 * The spans of every top-level `terraform { }` block.
 *
 * Terraform forbids expressions inside these entirely, so a local proposed here
 * would not load. Found by brace-matching rather than by line, because
 * `required_providers` nests.
 */
function terraformBlockSpans(hcl: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  const re = /(?:^|\n)\s*terraform\s*\{/g;
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((m = re.exec(hcl)) !== null) {
    const open = hcl.indexOf("{", m.index);
    if (open === -1) break;
    let depth = 0;
    let end = hcl.length;
    for (let i = open; i < hcl.length; i++) {
      if (hcl[i] === "{") depth++;
      else if (hcl[i] === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    spans.push({ start: m.index, end });
    re.lastIndex = end + 1;
  }
  return spans;
}

/**
 * Every hoistable string literal in one file, with where it sits. Skips
 * comments, heredocs, `terraform { }` blocks, interpolated strings, block
 * labels and map keys. Pure.
 */
export function hoistableLiterals(hcl: string): { value: string; line: number }[] {
  const skip = terraformBlockSpans(hcl);
  const inTerraformBlock = (i: number) => skip.some((s) => i >= s.start && i <= s.end);
  // One O(n) pass instead of an O(n) rescan per literal. Every string in value
  // position is a site here, so this is the rule where `lineOf`-per-site turns a
  // linear scan quadratic — see [[createLineMap]].
  const lines = createLineMap(hcl);

  const out: { value: string; line: number }[] = [];
  for (let i = 0; i < hcl.length; i++) {
    const ch = hcl[i];
    if (ch === "#" || (ch === "/" && hcl[i + 1] === "/")) {
      const nl = hcl.indexOf("\n", i);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === "/" && hcl[i + 1] === "*") {
      const close = hcl.indexOf("*/", i + 2);
      i = close === -1 ? hcl.length : close + 1;
      continue;
    }
    // A heredoc body is a template, and its content is not a literal anyone
    // hoists into a `local` one line at a time.
    if (ch === "<" && hcl[i + 1] === "<") {
      const m = /^<<[-~]?([A-Za-z_][A-Za-z0-9_]*)/.exec(hcl.slice(i, i + 80));
      if (m) {
        const openNl = hcl.indexOf("\n", i);
        if (openNl === -1) break;
        const cm = new RegExp(`\\n[ \\t]*${m[1]}[ \\t]*(?=\\n|$)`).exec(hcl.slice(openNl));
        i = cm ? openNl + cm.index + cm[0].length - 1 : hcl.length;
        continue;
      }
    }
    if (ch !== '"') continue;
    const end = stringEnd(hcl, i);
    const value = hcl.slice(i + 1, end);

    const usable =
      !inTerraformBlock(i) &&
      inValuePosition(hcl, i) &&
      !value.includes("${") &&
      !value.includes("%{") &&
      value.trim().length >= MIN_LENGTH &&
      !NEVER_HOIST.has(value.trim().toLowerCase());
    if (usable) out.push({ value, line: lines.lineAt(i) });
    i = end;
  }
  return out;
}

/**
 * Literals repeated at least `threshold` times within a single directory.
 * Sorted by directory then by literal, so two runs over the same tree report
 * the same findings in the same order. Pure.
 */
export function findRepeatedLiterals(
  files: readonly SourceFile[],
  threshold: number = DEFAULT_REPEAT_THRESHOLD,
): RepeatedLiteral[] {
  const out: RepeatedLiteral[] = [];
  for (const [dir, dirFiles] of groupFilesByDir(files)) {
    const byValue = new Map<string, LiteralOccurrence[]>();
    for (const { path: file, hcl } of [...dirFiles].sort((a, b) => a.path.localeCompare(b.path))) {
      for (const { value, line } of hoistableLiterals(hcl)) {
        pushInto(byValue, value, { file, line });
      }
    }
    for (const [value, occurrences] of [...byValue.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (occurrences.length < threshold) continue;
      out.push({ dir, value, occurrences });
    }
  }
  return out;
}

/** occurrences named in the evidence before it is truncated. */
const MAX_OCCURRENCES_LISTED = 6;

function whereList(occurrences: LiteralOccurrence[]): string {
  const shown = occurrences
    .slice(0, MAX_OCCURRENCES_LISTED)
    .map((o) => `${o.file}:${o.line}`)
    .join(", ");
  const rest = occurrences.length - MAX_OCCURRENCES_LISTED;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

/** Turn repeated literals into native concerns — one per (directory, literal). */
export function repeatedLiteralsToConcerns(repeated: RepeatedLiteral[]): Concern[] {
  return repeated.map((r) => {
    const first = r.occurrences[0]!;
    return buildConcern({
      source: NATIVE_SOURCE,
      rule: REPEATED_LITERAL,
      file: first.file,
      line: first.line,
      severity: BAND_SEVERITY.advisory,
      category: "style",
      evidence:
        `the literal \`"${r.value}"\` is written ${r.occurrences.length} times in ` +
        `${r.dir === "" ? "the repository root" : `\`${r.dir}\``} — ${whereList(r.occurrences)}. ` +
        "Each copy can be changed independently, so the one that is missed is a defect nothing " +
        "else looks for",
      remediation_hint:
        "Hoist it into a `locals` block in this directory and reference `local.<name>` at each " +
        "site. This is a behaviour-preserving edit — same value, same plan, no `moved {}` blocks — " +
        "so `terraform_equivalence_check` proves it a no-op. Name the local for what the value " +
        "MEANS rather than what it is: `local.data_bucket_prefix`, not `local.string_1`.",
    });
  });
}

/** Scan an already-read tree. Pure; no I/O of its own. */
export function scanRepeatedLiterals(
  files: readonly SourceFile[],
  threshold: number = DEFAULT_REPEAT_THRESHOLD,
): Concern[] {
  return repeatedLiteralsToConcerns(findRepeatedLiterals(files, threshold));
}
