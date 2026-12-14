import {
  cpSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { walkTfFiles } from "#app/mcp/modules";
import { runScanners } from "#app/mcp/terraform/scanners";
import { run } from "#app/mcp/terraform/subprocess";
import { resourceAddressAt } from "#app/mcp/terraform/suppressions";
import { untrustedTreeReason } from "#app/mcp/terraform/treeTrust";
import { type Concern, type ScannerOutcome, skipped } from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";
import { readFileAtBaseRef, resolveBaseCommitRef } from "#app/utils/config/baseRefRead";
import { type GateBase, gateBase } from "#app/utils/config/gateBaseRef";
import type { ResolvedToolSelection, ToolId } from "#app/utils/config/toolSelection";

/**
 * Suppressions the scanners apply themselves, judged against the target branch.
 *
 * Checkov, Trivy and TFLint drop a finding before the engine sees it when the tree carries a skip
 * comment (`#checkov:skip=`, `#trivy:ignore:`, `#tfsec:ignore:`, `# tflint-ignore:`) or, when the
 * tree is trusted, a config file of theirs that skips it (`.trivyignore` and `trivy.yaml` at the
 * root, `.checkov.yaml` and `.tflint.hcl` there and in a Terraform directory below it). On a pull
 * request's code that is policy the change wrote, like a waiver in `.arkwarden.yml`, and it takes
 * effect once merged.
 *
 * Not every scanner reports what it skipped (Trivy drops an inline-ignored misconfiguration without
 * a trace, and Checkov never evaluates a check its config skips), so this does not read their skip
 * reports. It scans a copy of the tree in which the skipped checks the target branch does not carry
 * (on the same resource, by the same scanner) are no longer skipped and the scanner config files are
 * the target branch's, and raises every finding that copy has and the real scan does not.
 */

/** The marker every raised finding's evidence carries. */
export const RERAISED_LABEL = "suppressed in this change, not on the target branch";

/** The scanners with suppressions of their own, by tool id. */
const SUPPRESSING_TOOLS: readonly ToolId[] = ["trivy", "checkov", "tflint"];
const SUPPRESSING_SOURCES: ReadonlySet<string> = new Set(["trivy", "checkov", "tflint"]);

/**
 * The config files only the scan root's copy of is read on a trusted tree: Trivy reads `trivy.yaml`
 * and its ignore file from its working directory and nowhere else.
 */
const ROOT_CONFIG_FILES = [".trivyignore", ".trivyignore.yaml", ".trivyignore.yml", "trivy.yaml"];

/**
 * The config files read in every Terraform directory, not only at the root. TFLint `--recursive`
 * loads each module directory's own `.tflint.hcl` (or `.tflint.json`), and Checkov reads the config
 * in the directory it is pointed at, which for a variable-file run is that root's directory.
 */
const DIRECTORY_CONFIG_FILES = [".checkov.yaml", ".checkov.yml", ".tflint.hcl", ".tflint.json"];

const CONFIG_NAMES: ReadonlySet<string> = new Set([
  ...ROOT_CONFIG_FILES,
  ...DIRECTORY_CONFIG_FILES,
]);

/**
 * The skip comments those scanners honour, each with the checks it names. Matched case-blind and
 * anywhere on a line, more widely than the scanners read them, so nothing they honour is missed.
 *
 * - Checkov (and its `bridgecrew:`/`cortex:` prefixes): `checkov:skip=ID[,ID…][:justification]`.
 * - Trivy and tfsec: a space-separated `trivy:ignore:ID[:exp:…][:ws:…]`, whose qualifiers widen or
 *   narrow what it covers, so the whole of it is the check it names.
 * - TFLint: `tflint-ignore: RULE[, RULE…]`, and `tflint-ignore-file:` for the whole file.
 */
const SKIP_DIRECTIVE =
  /(?<checkov>(?:checkov|bridgecrew|cortex):skip= *)(?<checkovIds>[A-Za-z_\d-]+(?:,[A-Za-z_\d-]+)*)?|(?<trivy>(?:trivy|tfsec):)(?<trivyRest>[^ ]*)|(?<tflint>tflint-ignore(?<file>-file)?(?:: )?)(?<tflintIds>[^\n*/#]*)/gi;

/** One skip directive on a line. */
interface SkipDirective {
  /** the prefix as written: the scanners match it exactly, so a changed prefix is another directive */
  prefix: string;
  /** offset of the prefix in the line */
  at: number;
  /** the checks it names, as written; a wildcard (`all`, `*`) is one more name, never a superset match */
  ids: string[];
  /** the span of the names, where a partly reviewed list is narrowed */
  idsAt: number;
  idsEnd: number;
  /** it covers the whole file, not one resource */
  fileWide: boolean;
}

function skipDirectives(line: string): SkipDirective[] {
  const out: SkipDirective[] = [];
  for (const m of line.matchAll(SKIP_DIRECTIVE)) {
    const g = m.groups ?? {};
    const prefix = g.checkov ?? g.trivy ?? g.tflint ?? "";
    // a `trivy:` token is a skip only with an `ignore` section; anything else there is left alone
    if (g.trivy !== undefined && !/(?:^|:)ignore:/i.test(g.trivyRest ?? "")) continue;
    const raw = g.checkovIds ?? g.trivyRest ?? g.tflintIds ?? "";
    const ids =
      g.trivy !== undefined
        ? [raw]
        : raw
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean);
    const idsAt = m.index + prefix.length;
    out.push({
      prefix,
      at: m.index,
      ids: ids.length > 0 ? ids : [""],
      idsAt,
      idsEnd: idsAt + raw.length,
      fileWide: g.file !== undefined,
    });
  }
  return out;
}

/** The most a file is read for its skip comments. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

/**
 * The resource a skip comment on line `i` (0-based) annotates: its enclosing block, else the next
 * code line, which is the block header for the above-the-resource placement.
 */
function anchorOf(content: string, lines: readonly string[], i: number): string {
  const enclosing = resourceAddressAt(content, i + 1);
  if (enclosing !== null) return enclosing;
  for (const next of lines.slice(i + 1)) {
    const text = next.trim();
    if (text === "" || text.startsWith("#") || text.startsWith("//")) continue;
    return text;
  }
  return "";
}

/**
 * What one check a skip directive names is ABOUT, independent of its line and of the comment's other
 * text: the file, the resource it annotates, the scanner's prefix and the check. A justification
 * that changes keeps the key; another check, a wildcard, wider qualifiers or another resource do not.
 */
function skipKey(file: string, anchor: string, d: SkipDirective, id: string): string {
  return [file, d.fileWide ? "" : anchor, d.prefix, id].join("\u0000");
}

/** Every skip key in a file's text. */
function skipKeys(content: string, file: string): Set<string> {
  const keys = new Set<string>();
  const lines = content.split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    const directives = skipDirectives(line);
    if (directives.length === 0) continue;
    const anchor = anchorOf(content, lines, i);
    for (const d of directives) for (const id of d.ids) keys.add(skipKey(file, anchor, d, id));
  }
  return keys;
}

/**
 * A line with only its reviewed checks left live: a directive none of whose checks the target branch
 * carries is defused (`checkov:skip=` becomes `checkov_skip=`, which no scanner reads), and one only
 * some of whose checks it carries is narrowed to those. The line never gains a line break, so every
 * line keeps its number.
 */
function reviewedLine(
  line: string,
  directives: readonly SkipDirective[],
  reviewed: (d: SkipDirective, id: string) => boolean,
): { text: string; changed: boolean } {
  let text = line;
  let changed = false;
  // right to left, so each edit leaves the offsets of the ones before it alone
  for (const d of [...directives].reverse()) {
    const kept = d.ids.filter((id) => reviewed(d, id));
    if (kept.length === d.ids.length) continue;
    changed = true;
    text =
      kept.length === 0
        ? text.slice(0, d.at) + d.prefix.replace(/[:-]/, "_") + text.slice(d.at + d.prefix.length)
        : text.slice(0, d.idsAt) + kept.join(",") + text.slice(d.idsEnd);
  }
  return { text, changed };
}

/** The files under `cwd` a skip comment could sit in: git's list, else the Terraform walk. */
function candidateFiles(cwd: string): string[] {
  const listed = run("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], cwd);
  if (listed.status === 0) return listed.stdout.split("\0").filter(Boolean);
  return walkTfFiles(cwd);
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** `child` is `root` or beneath it; both already real paths. */
function within(root: string, child: string): boolean {
  return child === root || child.startsWith(root + sep);
}

/** A regular file's text (never through a link), or null. */
function readRegular(path: string): string | null {
  const st = lstatOrNull(path);
  if (!st?.isFile() || st.size > MAX_FILE_BYTES) return null;
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

/**
 * What a path in the checkout holds, for judging its skip comments. The checkout is the pull
 * request's, so a path may be a link: one to a regular file inside the tree is read through (the
 * scanners read it too), and one that leaves the tree is `outside`: nothing here can say what the
 * scanners will find through it, so the review cannot stand.
 */
type HeadEntry =
  | { kind: "file"; text: string }
  | { kind: "link"; text: string }
  | { kind: "outside" }
  | { kind: "none" };

function headEntry(cwd: string, rel: string): HeadEntry {
  const path = join(cwd, rel);
  const st = lstatOrNull(path);
  if (!st) return { kind: "none" };
  if (st.isFile()) {
    const text = readRegular(path);
    return text === null ? { kind: "none" } : { kind: "file", text };
  }
  if (!st.isSymbolicLink()) return { kind: "none" };
  let target: string;
  try {
    target = realpathSync(path);
  } catch {
    // a dangling link: no scanner reads anything through it
    return { kind: "none" };
  }
  if (!within(realpathSync(cwd), target)) return { kind: "outside" };
  try {
    const tst = statSync(target);
    if (!tst.isFile() || tst.size > MAX_FILE_BYTES) return { kind: "none" };
    return { kind: "link", text: readFileSync(target, "utf-8") };
  } catch {
    return { kind: "none" };
  }
}

/**
 * Write (or, with null, remove) `rel` in the copy at `root`. The copy keeps the checkout's links
 * as links, so the target is never written through one: a link at the target is removed first, the
 * file is created fresh (`wx`), and its directory must be the copy's own: no link on the way to it,
 * not even one to elsewhere in the copy, which would write another directory's file.
 */
function writeInCopy(root: string, rel: string, content: string | null): void {
  const dest = join(root, rel);
  const realRoot = realpathSync(root);
  const realDir = realpathSync(dirname(dest));
  if (!within(realRoot, realDir) || realDir !== dirname(join(realRoot, rel))) {
    throw new Error(`${rel} resolves outside its place in the copy`);
  }
  if (lstatOrNull(dest)) rmSync(dest, { recursive: true, force: true });
  if (content !== null) writeFileSync(dest, content, { flag: "wx" });
}

/** One file's skip comments that the target branch does not carry. */
interface UnreviewedSkips {
  file: string;
  /** the file's text with those comments defused */
  defused: string;
  /** `file:line`, for the log and the summary */
  sites: string[];
}

function baseFile(cwd: string, base: GateBase, file: string): string | null | "unavailable" {
  if (base.kind !== "base") return "unavailable";
  try {
    const source = readFileAtBaseRef(cwd, base.ref, file);
    if (source.kind === "unavailable") return "unavailable";
    return source.kind === "file" ? source.raw : null;
  } catch {
    return "unavailable";
  }
}

function unreviewedSkips(
  cwd: string,
  base: GateBase,
  files: readonly string[],
): { skips: UnreviewedSkips[]; outside: string[] } {
  const out: UnreviewedSkips[] = [];
  const outside: string[] = [];
  for (const file of files) {
    const entry = headEntry(cwd, file);
    if (entry.kind === "outside") outside.push(file);
    if (entry.kind !== "file" && entry.kind !== "link") continue;
    const head = entry.text;
    const lines = head.split(/(?<=\n)/);
    const bare = head.split(/\r?\n/);
    if (!bare.some((line) => skipDirectives(line).length > 0)) continue;
    const onBase = entry.kind === "file" ? baseFile(cwd, base, file) : "unavailable";
    // a target branch that cannot be read vouches for no check, and none vouches for one read
    // through a link: the copy replaces the link with a file, all of its skip comments defused
    const baseKeys =
      typeof onBase === "string" && onBase !== "unavailable"
        ? skipKeys(onBase, file)
        : new Set<string>();
    const sites: string[] = [];
    for (const [i, line] of bare.entries()) {
      const directives = skipDirectives(line);
      if (directives.length === 0) continue;
      const anchor = anchorOf(head, bare, i);
      const { text, changed } = reviewedLine(line, directives, (d, id) =>
        baseKeys.has(skipKey(file, anchor, d, id)),
      );
      if (!changed) continue;
      // keep the line's own ending
      lines[i] = text + (lines[i] ?? "").slice(line.length);
      sites.push(`${file}:${i + 1}`);
    }
    if (sites.length > 0) out.push({ file, defused: lines.join(""), sites });
  }
  return { skips: out, outside };
}

/** A scanner config file this change adds, edits or removes, with the target branch's copy. */
interface ConfigChange {
  file: string;
  /** the target branch's text; null when it has none or cannot be read */
  base: string | null;
}

/**
 * Where the scanners read config from: the root's files, and the per-directory ones in the root and
 * in every directory holding Terraform (the directories TFLint recurses into and Checkov is pointed
 * at). A directory with no Terraform in this tree is never scanned, whatever the base holds there.
 */
function configPaths(files: readonly string[]): string[] {
  const dirs = new Set([""]);
  for (const file of files) {
    const rel = file.split(sep).join("/");
    if (!/\.tf(?:\.json)?$/i.test(rel)) continue;
    const slash = rel.lastIndexOf("/");
    dirs.add(slash < 0 ? "" : rel.slice(0, slash));
  }
  const paths = [...ROOT_CONFIG_FILES];
  for (const dir of dirs) {
    for (const name of DIRECTORY_CONFIG_FILES) paths.push(dir ? `${dir}/${name}` : name);
  }
  return paths;
}

/**
 * The scanner config files the target branch holds, by path, or `unavailable`. Listed once, so a
 * tree with many Terraform directories costs one `git ls-tree`, not a read per path.
 */
function baseConfigPaths(cwd: string, base: GateBase): Set<string> | "unavailable" {
  if (base.kind !== "base") return "unavailable";
  try {
    const ref = resolveBaseCommitRef(cwd, base.ref);
    if (!ref) return "unavailable";
    // paths relative to `cwd`, NUL-separated and never quoted
    const listing = run("git", ["ls-tree", "-r", "-z", "--name-only", ref, "--", "."], cwd);
    if (listing.status !== 0) return "unavailable";
    return new Set(
      listing.stdout
        .split("\0")
        .filter((path) => CONFIG_NAMES.has(path.slice(path.lastIndexOf("/") + 1))),
    );
  } catch {
    return "unavailable";
  }
}

function changedConfig(cwd: string, base: GateBase, files: readonly string[]): ConfigChange[] {
  const out: ConfigChange[] = [];
  const onBaseList = baseConfigPaths(cwd, base);
  for (const file of configPaths(files)) {
    const st = lstatOrNull(join(cwd, file));
    // anything but a regular file it can read (a link, a directory, one too large) is not compared:
    // the copy gets the target branch's file in its place
    const head = st?.isFile() ? (readRegular(join(cwd, file)) ?? undefined) : st ? undefined : null;
    if (onBaseList === "unavailable") {
      if (head !== null) out.push({ file, base: null });
      continue;
    }
    const onBase = onBaseList.has(file) ? baseFile(cwd, base, file) : null;
    if (onBase === "unavailable") {
      if (head !== null) out.push({ file, base: null });
      continue;
    }
    if (head !== onBase) out.push({ file, base: onBase });
  }
  return out;
}

export interface SuppressionReview {
  /** the findings a suppression this change added hid, labelled, as open findings */
  reraised: Concern[];
  /** skip comments this change added, as `file:line` */
  addedSkips: string[];
  /** scanner config files this change adds, edits or removes */
  configChanged: string[];
  /** whether the tree's scanner config is read on this run (it is only on a trusted tree) */
  configApplies: boolean;
  /** scanners whose suppressions could not be checked, with why; their result cannot stand */
  unchecked: { source: Concern["source"]; reason: string }[];
}

interface SuppressionReviewDeps {
  scan?: typeof runScanners;
  base?: GateBase;
  /** the run's log counts findings without naming them: a skip comment's file and line are left out */
  countsOnly?: boolean | undefined;
}

/** Only the scanners with suppressions of their own, and only those the run already had on. */
function suppressingOnly(selection: ResolvedToolSelection | undefined): ResolvedToolSelection {
  return {
    enabled: (id) => SUPPRESSING_TOOLS.includes(id) && (selection?.enabled(id) ?? true),
    offReason: (id) =>
      SUPPRESSING_TOOLS.includes(id)
        ? selection?.offReason(id)
        : "not re-run: it has no suppressions of its own",
    gated: selection?.gated ?? [],
    disabled: selection?.disabled ?? [],
    unknownTokens: [],
  };
}

/**
 * Re-check the scanners' own suppressions on a pull request's code. Undefined when the run is not a
 * pull request's (a local run, a push build): the tree is then the reviewed state and its
 * suppressions apply as they always have. A pull request whose target branch cannot be read is
 * judged as if that branch had no suppression at all, the way its waivers are.
 */
export async function reviewScannerSuppressions(
  cwd: string,
  outcomes: readonly ScannerOutcome[],
  opts: Parameters<typeof runScanners>[1] & {},
  tmp: string,
  deps: SuppressionReviewDeps = {},
): Promise<SuppressionReview | undefined> {
  const base = deps.base ?? gateBase();
  if (base.kind === "not-a-pr") return undefined;
  const configApplies = untrustedTreeReason() === undefined;
  const files = candidateFiles(cwd);
  const { skips, outside } = unreviewedSkips(cwd, base, files);
  const config = changedConfig(cwd, base, files);
  const review: SuppressionReview = {
    reraised: [],
    addedSkips: skips.flatMap((s) => s.sites),
    configChanged: config.map((c) => c.file),
    configApplies,
    unchecked: [],
  };
  if (review.configChanged.length > 0) {
    log.warning(
      `» this change edits scanner config (${review.configChanged.join(", ")}); ` +
        (configApplies
          ? "the target branch's copy is what judges it"
          : "the tree is untrusted, so the scanners do not read it"),
    );
  }
  const ran = outcomes.filter((o) => o.ran && SUPPRESSING_SOURCES.has(o.source));
  if (outside.length > 0) {
    const reason = `${outside.slice(0, 3).join(", ")} links outside the checkout, so the suppressions the scanners read through it cannot be judged`;
    for (const o of ran) review.unchecked.push({ source: o.source, reason });
    log.warning(`» ${reason}`);
    return review;
  }
  if (ran.length === 0 || (skips.length === 0 && (!configApplies || config.length === 0))) {
    return review;
  }
  if (skips.length > 0) {
    log.warning(
      `» this change adds ${review.addedSkips.length} scanner skip comment(s) the target branch does ` +
        (deps.countsOnly
          ? "not carry; "
          : `not carry (${review.addedSkips.slice(0, 5).join(", ")}${review.addedSkips.length > 5 ? ", …" : ""}); `) +
        "re-scanning without them",
    );
  }

  let shadow: string | undefined;
  try {
    shadow = mkdtempSync(join(tmp, "suppression-review-"));
    const root = shadow;
    // the tree as scanned, less git's store and the provider binaries init downloaded (a copy of
    // each would be hundreds of megabytes, and no static scanner reads them)
    cpSync(cwd, root, {
      recursive: true,
      // a link is copied as a link, never followed out of the checkout
      verbatimSymlinks: true,
      filter: (src) => {
        const rel = src.slice(cwd.length).split(sep).join("/");
        return !/(^|\/)\.git$/.test(rel) && !/(^|\/)\.terraform\/providers$/.test(rel);
      },
    });
    for (const s of skips) writeInCopy(root, s.file, s.defused);
    if (configApplies) for (const c of config) writeInCopy(root, c.file, c.base);
    const scan = deps.scan ?? runScanners;
    const again = await scan(root, {
      ...opts,
      selection: suppressingOnly(opts.selection),
      checkovSkipRules: undefined,
    });
    for (const before of ran) {
      const after = again.find((o) => o.source === before.source);
      if (!after?.ran) {
        review.unchecked.push({
          source: before.source,
          reason: `the re-scan without this change's suppressions did not run (${after?.skipped_reason ?? "no result"})`,
        });
        continue;
      }
      const seen = new Set(before.concerns.map((c) => c.id));
      for (const c of after.concerns) {
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        review.reraised.push({ ...c, evidence: `${c.evidence} (${RERAISED_LABEL})` });
      }
    }
  } catch (error) {
    const reason = `the re-scan without this change's suppressions failed (${error instanceof Error ? error.message : String(error)})`;
    for (const o of ran) review.unchecked.push({ source: o.source, reason });
  } finally {
    if (shadow) rmSync(shadow, { recursive: true, force: true });
  }
  if (review.reraised.length > 0) {
    log.warning(
      `» ${review.reraised.length} finding(s) were ${RERAISED_LABEL}; they count as open findings`,
    );
  }
  return review;
}

/**
 * The outcomes with the review applied: each raised finding joins its scanner's findings, and a
 * scanner whose suppressions could not be checked is reported as not run, so the gate cannot pass
 * on a result a suppression of this change may have shaped.
 */
export function applySuppressionReview(
  outcomes: readonly ScannerOutcome[],
  review: SuppressionReview | undefined,
): ScannerOutcome[] {
  if (!review) return [...outcomes];
  return outcomes.map((o) => {
    const unchecked = review.unchecked.find((u) => u.source === o.source);
    if (unchecked) return skipped(o.source, `not judged: ${unchecked.reason}`);
    const raised = review.reraised.filter((c) => c.source === o.source);
    return raised.length > 0 ? { ...o, concerns: [...o.concerns, ...raised] } : o;
  });
}
