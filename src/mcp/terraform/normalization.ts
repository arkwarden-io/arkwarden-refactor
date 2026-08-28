/**
 * Idiomatic-normalisation DETECTION — the Refactor verb's companion to
 * moduleExtraction.ts. Module extraction lifts raw resources behind a boundary;
 * this finds the OTHER provably-equivalent refactor: in-place idiomatic cleanup of
 * legacy HCL that changes STRUCTURE/SYNTAX but not behaviour, so a repo that is
 * already modular but stylistically dated still has a real refactor to ship.
 *
 * Every kind here is a no-op the keys-free equivalence check proves: the resource
 * set and per-resource argument NAMES are untouched, addresses don't move (zero
 * `moved {}` needed), and `terraform validate` + `fmt` stay clean. That is the hard
 * boundary — anything that changes a resource TYPE or the managed-resource set
 * (e.g. `aws_launch_configuration`→`aws_launch_template`, `aws_elb`→`aws_lb`) is
 * behaviour-ALTERING modernisation and belongs to Remediate, NOT here; the
 * equivalence check would reject it as a resource-set diff anyway.
 *
 * Pure parsing over files already on disk — no subprocess, no network — mirroring
 * moduleExtraction.ts.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { walkTfFiles } from "#app/mcp/modules";
import { lineMapFor, parseBlocks, precedingChar } from "#app/mcp/terraform/hcl";
import {
  BAND_SEVERITY,
  LEGACY_BLOCK_ASSIGNMENT,
  LEGACY_INTERPOLATION,
  NATIVE_SOURCE,
} from "#app/mcp/terraform/nativeRules";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";

export type NormalizationKind = "redundant_interpolation" | "legacy_block_assignment";

/**
 * Whether `terraform fmt` already rewrites this site.
 *
 * Measured against Terraform 1.15.8, not assumed: `fmt` unwraps a redundant
 * interpolation when it is the ENTIRE right-hand side of an attribute
 * assignment in a BLOCK body — top level or inside a nested block — and leaves
 * every other position alone:
 *
 *   top_level  = "${var.a}"          → var.a          REWRITTEN
 *   nested_block { inner = "${e}" }  → e              REWRITTEN
 *   in_list    = ["${var.b}"]        → unchanged
 *   in_map     = { k = "${var.c}" }  → unchanged
 *   in_call    = length("${var.d}")  → unchanged
 *   in_ternary = c ? "${var.g}" : "" → unchanged
 *
 * The DETECTOR reports both, because `terraform_normalization_candidates`
 * proposes the whole cleanup in one pass and there is no reason to leave half
 * of it for a later `fmt`. The RULE reports only the unreachable ones: naming a
 * position `fmt` fixes for free claims credit for someone else's work and
 * inflates the violation count in the standards report.
 */
export type SitePosition = "fmt-rewrites" | "fmt-leaves";

export interface NormalizationSite {
  kind: NormalizationKind;
  /** whether `terraform fmt` already handles this site. See [[SitePosition]]. */
  position: SitePosition;
  /** 1-based line of the offending snippet. */
  line: number;
  /** the snippet as written. */
  before: string;
  /** the idiomatic, behaviour-identical rewrite (advisory — the agent writes the edit). */
  after: string;
}

// --- redundant whole-string interpolation (pure) -----------------------------

/**
 * Find the index of the closing `}` matching the `{` at `openBrace`, string-aware
 * (a `}` inside a nested string literal doesn't close it) and nesting-aware.
 * Mutually recursive with {@link stringLiteralEnd} so `${file("x{}y")}` matches.
 */
function interpolationEnd(hcl: string, openBrace: number): number {
  let depth = 0;
  for (let i = openBrace; i < hcl.length; i++) {
    const ch = hcl[i];
    if (ch === '"') {
      i = stringLiteralEnd(hcl, i);
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return hcl.length - 1;
}

/**
 * The index of the closing quote of the string literal opening at `openQuote`,
 * escape-aware and interpolation-aware (a `"` inside a `${ … }` is part of the
 * interpolation, not the string's end — `"${coalesce(var.a, "x")}"`).
 */
function stringLiteralEnd(hcl: string, openQuote: number): number {
  for (let i = openQuote + 1; i < hcl.length; i++) {
    const ch = hcl[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === '"') return i;
    if ((ch === "$" || ch === "%") && hcl[i + 1] === "{") {
      i = interpolationEnd(hcl, i + 1);
    }
  }
  return hcl.length - 1;
}

/**
 * What the innermost unclosed bracket around a position is.
 *
 * `fmt` only rewrites inside a BLOCK body, so an object literal has to be told
 * apart from a block — and both are `{ … }` containing `k = v`. The difference
 * is what precedes the brace: an object literal is a VALUE, so it follows `=`,
 * `(`, `,` or `[`; a block body follows a block header (`resource "a" "b"`,
 * `nested_block`).
 */
type Container = "block" | "object" | "list" | "call";

function braceKind(hcl: string, openBrace: number): Container {
  const prev = precedingChar(hcl, openBrace);
  return prev === "=" || prev === "(" || prev === "," || prev === "[" ? "object" : "block";
}

/**
 * Whether a string literal at `index` sits where `fmt` would rewrite it: the
 * whole right-hand side of an `ident =` inside a block body.
 *
 * The `=` must be an assignment, not the tail of `==`/`!=`/`<=`/`>=` — a
 * comparison's operand is an expression position `fmt` leaves alone, and
 * mistaking one for an assignment would silence a site the rule should report.
 */
function isFmtRewritten(hcl: string, index: number, stack: Container[]): boolean {
  if ((stack[stack.length - 1] ?? "block") !== "block") return false;
  const prev = precedingChar(hcl, index);
  if (prev !== "=") return false;
  const eq = hcl.lastIndexOf("=", index - 1);
  const before = precedingChar(hcl, eq);
  return before !== "=" && before !== "!" && before !== "<" && before !== ">";
}

/**
 * Find every string literal that is EXACTLY one full-span interpolation
 * (`"${ expr }"`), where dropping the wrapper to a bare `expr` is a behaviour-
 * identical HCL2 rewrite (the canonical 0.11→0.12 cleanup). Skips comments and
 * heredocs, and naturally excludes `"$${literal}"` (an escaped, non-interpolated
 * `${`) and partial templates like `"${a}-${b}"` (where the quotes are load-bearing).
 */
export function findRedundantInterpolations(hcl: string): NormalizationSite[] {
  const out: NormalizationSite[] = [];
  // Brackets seen so far and still open. Maintained in the SAME pass, so it can
  // never disagree with the scan about what is a comment, a heredoc or a string.
  const stack: Container[] = [];
  // A 0.11-era file carries dozens of these sites; resolving each one's line by
  // rescanning from the start is what makes a per-site rule quadratic.
  const lineMap = lineMapFor(hcl);
  for (let i = 0; i < hcl.length; i++) {
    const ch = hcl[i];
    // skip line comments
    if (ch === "#" || (ch === "/" && hcl[i + 1] === "/")) {
      const nl = hcl.indexOf("\n", i);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    // skip block comments
    if (ch === "/" && hcl[i + 1] === "*") {
      const close = hcl.indexOf("*/", i + 2);
      i = close === -1 ? hcl.length : close + 1;
      continue;
    }
    // skip heredocs (their bodies are templates we don't normalise)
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
    if (ch === "{") {
      stack.push(braceKind(hcl, i));
      continue;
    }
    if (ch === "[") {
      stack.push("list");
      continue;
    }
    if (ch === "(") {
      stack.push("call");
      continue;
    }
    // An unbalanced closer is malformed HCL; popping an empty stack is a no-op
    // rather than a throw, because a scan of a broken file must degrade, never
    // crash the run that is trying to report on it.
    if (ch === "}" || ch === "]" || ch === ")") {
      stack.pop();
      continue;
    }
    if (ch !== '"') continue;
    const end = stringLiteralEnd(hcl, i);
    // full-span single interpolation: opens `${`, and its matching `}` is the last
    // inner char (immediately before the closing quote).
    if (hcl[i + 1] === "$" && hcl[i + 2] === "{") {
      const close = interpolationEnd(hcl, i + 2);
      if (close === end - 1) {
        const expr = hcl.slice(i + 3, close).trim();
        if (expr) {
          out.push({
            kind: "redundant_interpolation",
            position: isFmtRewritten(hcl, i, stack) ? "fmt-rewrites" : "fmt-leaves",
            line: lineMap.lineAt(i),
            before: hcl.slice(i, end + 1),
            after: expr,
          });
        }
      }
    }
    i = end;
  }
  return out;
}

// --- legacy HCL0.11 map-argument block syntax (pure) --------------------------

/**
 * HCL0.11 assigned a map/object argument with a bare block — `vars { … }` — where
 * HCL2 requires `vars = { … }`. The argument is the same name and the same data,
 * so the conversion is behaviour-preserving (and `terraform validate` rejects the
 * old form on modern Terraform).
 *
 * The match requires BOTH halves: the argument name AND an enclosing block type
 * known to take that name as a map. A bare name match reported
 * `google_composer_environment`'s genuine `config` BLOCK as legacy syntax — a
 * nested block is exactly what this rule promises never to mistake for a map
 * argument, and `config` is only one on the types named here. The trade stays
 * missed instances, never false ones.
 */
const LEGACY_BLOCK_ARGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  // the HCL 0.11 classics: `data "template_file" { vars { … } }` and
  // `data "terraform_remote_state" { config { … } }`.
  ["vars", new Set(["template_file"])],
  ["config", new Set(["terraform_remote_state"])],
]);

export function findLegacyBlockAssignments(hcl: string): NormalizationSite[] {
  const out: NormalizationSite[] = [];
  // block spans of the types that can enclose a legacy map argument — computed
  // once; the line loop just asks which span a hit falls inside.
  const enclosing = parseBlocks(hcl, ["resource", "data"]).filter((b) => b.labels[0]);
  const encloserAt = (line: number): string | null => {
    // innermost wins: the narrowest span containing the line.
    let best: { type: string; span: number } | null = null;
    for (const b of enclosing) {
      if (line < b.line || line > b.endLine) continue;
      const span = b.endLine - b.line;
      if (!best || span < best.span) best = { type: b.labels[0] ?? "", span };
    }
    return best?.type ?? null;
  };
  const lines = hcl.split("\n");
  for (let n = 0; n < lines.length; n++) {
    const m = /^(\s*)([A-Za-z_][A-Za-z0-9_]*)\s*\{\s*$/.exec(lines[n] ?? "");
    const allowedIn = m ? LEGACY_BLOCK_ARGS.get(m[2] ?? "") : undefined;
    if (!allowedIn) continue;
    const type = encloserAt(n + 1);
    if (type === null || !allowedIn.has(type)) continue;
    out.push({
      kind: "legacy_block_assignment",
      // terraform fmt does not add the equals sign; on modern Terraform this
      // form does not even parse, so there is nothing for a formatter to reach.
      position: "fmt-leaves",
      line: n + 1,
      before: `${m?.[2]} {`,
      after: `${m?.[2]} = {`,
    });
  }
  return out;
}

/** every normalisation site in one file, in line order. */
export function scanNormalizations(hcl: string): NormalizationSite[] {
  return [...findRedundantInterpolations(hcl), ...findLegacyBlockAssignments(hcl)].sort(
    (a, b) => a.line - b.line,
  );
}

// --- workspace scan (I/O composition) ----------------------------------------

export interface NormalizationFile {
  file: string;
  count: number;
  kind_counts: Record<NormalizationKind, number>;
  /** a capped sample of the actual sites, for the agent to anchor its edits. */
  sites: NormalizationSite[];
}

/** files shown in the result, and sites shown per file — caps so a legacy-heavy
 *  repo reports a digestible summary, not a thousand-line dump. */
const MAX_FILES = 30;
const MAX_SITES_PER_FILE = 12;

export function findNormalizationCandidates(cwd: string): NormalizationFile[] {
  const out: NormalizationFile[] = [];
  for (const rel of walkTfFiles(cwd)) {
    let text: string;
    try {
      text = readFileSync(join(cwd, rel), "utf8");
    } catch {
      continue;
    }
    const sites = scanNormalizations(text);
    if (sites.length === 0) continue;
    const kindCounts: Record<NormalizationKind, number> = {
      redundant_interpolation: 0,
      legacy_block_assignment: 0,
    };
    for (const s of sites) kindCounts[s.kind]++;
    out.push({
      file: rel.replace(/\\/g, "/"),
      count: sites.length,
      kind_counts: kindCounts,
      sites: sites.slice(0, MAX_SITES_PER_FILE),
    });
    if (out.length >= MAX_FILES) break;
  }
  return out;
}

// --- M-D rule 2: the same detector, as native rules ---------------------------

/**
 * ONE CONCERN PER SITE, and only for sites `terraform fmt` does not reach.
 *
 * Both halves of that were decided the other way first, and both were wrong for
 * the same reason: they were decided without reading `md-01-legacy-interpolation`,
 * the fixture written to pin this rule. Recorded as G17.
 *
 *   - **Position.** `fmt` unwraps a redundant interpolation on the right-hand
 *     side of a block-body attribute assignment and leaves every other position
 *     alone. Reporting the ones it fixes claims credit for work the formatter
 *     does for free and inflates the violation count in the standards report,
 *     which RPT renders. It is the same principle that descoped block ordering
 *     to `fmt` in the first place. The DETECTOR still returns them — the Refactor
 *     verb should propose the whole cleanup in one pass — so the filter belongs
 *     here, in the rule, and nowhere else.
 *
 *   - **Granularity.** Per-site, like every other rule in the pack. The
 *     per-file aggregation this started with was justified by volume, and once
 *     the `fmt`-reachable positions are excluded that argument mostly
 *     evaporates: what is left is the handful of places inside map literals,
 *     lists, calls and ternaries that a formatter will never touch, and a
 *     reviewer wants the exact lines.
 */

const NORMALIZATION_RULE: Record<NormalizationKind, string> = {
  redundant_interpolation: LEGACY_INTERPOLATION,
  legacy_block_assignment: LEGACY_BLOCK_ASSIGNMENT,
};

const NORMALIZATION_EVIDENCE: Record<NormalizationKind, (site: NormalizationSite) => string> = {
  redundant_interpolation: (site) =>
    `\`${site.before}\` is exactly one interpolation, which Terraform evaluates identically to the ` +
    `bare \`${site.after}\`. This position is inside a map literal, list, call or conditional, so ` +
    "`terraform fmt` does not rewrite it — verified against Terraform 1.15.8",
  legacy_block_assignment: (site) =>
    `\`${site.before}\` assigns a map argument with HCL 0.11 block syntax; the modern form is ` +
    `\`${site.after}\`. Both carry the same value, and \`fmt\` does not add the missing \`=\``,
};

const NORMALIZATION_HINT: Record<NormalizationKind, string> = {
  redundant_interpolation:
    // biome-ignore lint/suspicious/noTemplateCurlyInString: this quotes Terraform's interpolation syntax in the remediation text — a template literal would interpolate the example the hint exists to show
    'Unwrap it to the bare expression — `"${var.name}"` becomes `var.name`. This is a ' +
    "behaviour-identical rewrite: the managed-resource set and every resource's argument names are " +
    "untouched, so it needs ZERO `moved {}` blocks and `terraform_equivalence_check` proves it a no-op. " +
    "`terraform_normalization_candidates` returns the exact `before`/`after` for every site, including " +
    "the ones `terraform fmt` will fix on its own and this rule deliberately stays quiet about.",
  legacy_block_assignment:
    "Add the `=` — `vars {` becomes `vars = {`. Same value, same plan; the block form is a leftover " +
    "from HCL 0.11 that modern Terraform still tolerates.",
};

/**
 * Turn one file's normalisation sites into native concerns.
 *
 * Emitted in the RULE map's order rather than the order sites were found, so a
 * file with both kinds produces a stable sequence — two runs over the same tree
 * that disagree about ordering make a diff of the findings unreadable.
 */
export function normalizationsToConcerns(sites: NormalizationSite[], file: string): Concern[] {
  const concerns: Concern[] = [];
  for (const kind of Object.keys(NORMALIZATION_RULE) as NormalizationKind[]) {
    for (const site of sites) {
      if (site.kind !== kind) continue;
      // The one filter. See the module note above: `fmt` gets no credit here.
      if (site.position === "fmt-rewrites") continue;
      concerns.push(
        buildConcern({
          source: NATIVE_SOURCE,
          rule: NORMALIZATION_RULE[kind],
          file,
          line: site.line,
          severity: BAND_SEVERITY.advisory,
          category: "style",
          evidence: NORMALIZATION_EVIDENCE[kind](site),
          remediation_hint: NORMALIZATION_HINT[kind],
        }),
      );
    }
  }
  return concerns;
}

/** Scan an already-read tree. Pure; no I/O of its own. */
export function scanNormalizationRules(files: readonly SourceFile[]): Concern[] {
  const out: Concern[] = [];
  for (const { path: file, hcl } of files) {
    out.push(...normalizationsToConcerns(scanNormalizations(hcl), file));
  }
  return out;
}
