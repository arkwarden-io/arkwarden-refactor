/**
 * A finding a fix silenced is not a finding it fixed.
 *
 * Checkov, Trivy and TFLint drop a finding when the tree carries a skip comment for it or a config
 * file that ignores it, so after an edit that only adds `#checkov:skip=…` the re-scan comes back
 * clean. terraform_verify_remediation therefore re-checks the scanners' own suppressions against the
 * tree as it stood when the run first read its findings (`recordTreeBeforeFix`), with the same review
 * the pull request gate does against the target branch.
 *
 * The review compares a skip by file and resource, so one that was there all along looks new once a
 * fix moves or renames its resource, and a config file that is a link always looks changed. Neither
 * silences anything new, so what the review raises is counted here only when it is not explained by
 * what was there before (see `silencedByFix`).
 */

import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";
import type { ScanSession } from "#app/mcp/terraform/scanSession";
import { siteOf } from "#app/mcp/terraform/verifySites";
import {
  type Concern,
  concernKeyOf,
  type GateBase,
  parseBlocks,
  type RunScannersOptions,
  reviewScannerSuppressions,
  type runScanners,
  type ScannerOutcome,
  type SuppressionReview,
} from "#app/scan/index";
import { log } from "#app/utils/cli";
import { gitExec } from "#app/utils/gitExec";

type Source = Concern["source"];

/**
 * Every skip directive the three scanners honour, for `git grep -E` and for a RegExp alike. Matched
 * one line at a time: a line break in it would make git read it as two patterns.
 */
const SKIP_TOKEN =
  "(checkov|bridgecrew|cortex):skip= *[A-Za-z0-9_,-]*|(trivy|tfsec):[^ \t\r]*ignore:[^ \t\r]*|tflint-ignore(-file)?[^*/#\r]*";
/** The files a scanner takes its config from, by name. */
export const CONFIG_NAMES: readonly string[] = [
  ".trivyignore",
  ".trivyignore.yaml",
  ".trivyignore.yml",
  "trivy.yaml",
  ".checkov.yaml",
  ".checkov.yml",
  ".checkov.baseline",
  ".tflint.hcl",
  ".tflint.json",
];
/** A module `terraform init` downloaded: its skips are its author's, not this change's. */
const DOWNLOADED = /(^|\/)\.terraform\//;
const NOT_DOWNLOADED = ":(top,exclude,glob)**/.terraform/**";
const TERRAFORM_SPECS = [":(top,glob)**/*.tf", ":(top,glob)**/*.tofu", NOT_DOWNLOADED];
const SNAPSHOT_SPECS = [...CONFIG_NAMES.map((name) => `:(top,glob)**/${name}`), ...TERRAFORM_SPECS];
/** A key of a scanner config that names another file whose content silences findings. */
const CONFIG_REFERENCE =
  /^[ \t]*(?:baseline|ignore-policy|ignorefile|ignore-file)[ \t]*:[ \t]*["']?([^"'#\r\n]+?)["']?[ \t]*(?:#.*)?$/gim;
/** The scan package reads no skip comment past this size. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

function commitOf(cwd: string, ref: string): string | null {
  let ok = true;
  const id = gitExec(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd,
    log: false,
    onError: () => {
      ok = false;
    },
  });
  return ok && id !== "" ? id : null;
}

function inRepository(cwd: string): boolean {
  let inside = true;
  gitExec(["rev-parse", "--show-toplevel"], {
    cwd,
    log: false,
    onError: () => {
      inside = false;
    },
  });
  return inside;
}

/** Where `target`, as written in directory `dir` of the repository, leads from the repository's root. */
const fromTop = (top: string, dir: string, target: string): string =>
  posix.relative(top, posix.resolve(top, dir, target));

/** Whether a path from the repository's root, or a full one, leaves the repository. */
const leaves = (path: string): boolean =>
  path === ".." || path.startsWith("../") || posix.isAbsolute(path);

/**
 * What reading `target`, as written in directory `dir`, passes through: every link on the way, linked
 * directories included, and the file at the end, each from the repository's root. Followed one
 * component at a time as the system does, because `..` after a linked directory is the parent of what
 * the link leads to. It ends at the first step out of the repository, listed as a path that leaves
 * it. Empty when there is nothing to read there.
 */
function placesOnTheWay(top: string, dir: string, target: string): string[] {
  if (!existsSync(posix.isAbsolute(target) ? target : `${top}/${dir}/${target}`)) return [];
  const out: string[] = [];
  let at = "";
  let rest = posix.isAbsolute(target) ? [target] : [...dir.split("/"), ...target.split("/")];
  while (rest.length > 0) {
    const [part = "", ...after] = rest;
    rest = after;
    if (posix.isAbsolute(part)) {
      // only as it is written: tidying the path would drop a `..` that comes after a link
      if (part !== top && !part.startsWith(`${top}/`)) return [...out, part];
      at = "";
      rest = [...part.slice(top.length).split("/"), ...after];
      continue;
    }
    if (part === "" || part === ".") continue;
    at = posix.join(at, part);
    if (leaves(at)) return [...out, at];
    if (!lstatSync(join(top, at)).isSymbolicLink()) continue;
    out.push(at);
    const link = readlinkSync(join(top, at));
    at = posix.dirname(at);
    rest = [...(posix.isAbsolute(link) ? [link] : link.split("/")), ...after];
  }
  return [...out, at];
}

/**
 * The files the scanner config at `path` gets its content from: where each link leads, and what the
 * config names. `path` and the result are from the repository's root, `prefix` is the scanned
 * directory there. One outside the repository is listed, as a path that leaves it, but never read.
 */
function configSources(top: string, prefix: string, path: string): string[] {
  const out = placesOnTheWay(top, "", path);
  const file = out.at(-1);
  if (file === undefined || leaves(file)) return out;
  const st = statSync(join(top, file));
  if (st.isFile() && st.size <= MAX_FILE_BYTES) {
    for (const m of readFileSync(join(top, file), "utf-8").matchAll(CONFIG_REFERENCE)) {
      const named = (m[1] ?? "").trim();
      if (named === "") continue;
      for (const dir of [posix.dirname(path), prefix]) out.push(...placesOnTheWay(top, dir, named));
    }
  }
  return [...new Set(out)].filter((place) => place !== path);
}

/**
 * The working tree as a commit nothing points at: HEAD, with every Terraform and scanner config file
 * as it is on disk, committed or not and ignored by git or not (a scanner reads them either way).
 * Built in an index of its own, so neither the repository's index nor a flag set on an entry of it
 * (`--assume-unchanged`) has a say. Null outside a repository, or when git cannot build it.
 */
function snapshotTree(cwd: string, tmpdir: string): string | null {
  const id = randomUUID();
  const index = join(tmpdir, `tree-${id}.index`);
  const list = join(tmpdir, `tree-${id}.paths`);
  const who = { NAME: "arkwarden", EMAIL: "arkwarden@localhost" };
  const env = {
    GIT_INDEX_FILE: index,
    GIT_AUTHOR_NAME: who.NAME,
    GIT_AUTHOR_EMAIL: who.EMAIL,
    GIT_COMMITTER_NAME: who.NAME,
    GIT_COMMITTER_EMAIL: who.EMAIL,
  };
  try {
    const top = gitExec(["rev-parse", "--show-toplevel"], { cwd, log: false });
    const prefix = gitExec(["rev-parse", "--show-prefix"], { cwd, log: false });
    // a sparse checkout refuses to add a path outside its cone, one that is not on disk included
    const git = (args: string[], onError?: () => void): string =>
      gitExec(["-c", "core.sparseCheckout=false", ...args], {
        cwd: top,
        log: false,
        env,
        ...(onError ? { onError } : {}),
      });
    const head = commitOf(top, "HEAD");
    if (head !== null) git(["read-tree", head]);
    const paths = git(["ls-files", "-z", "--cached", "--others", "--", ...SNAPSHOT_SPECS]);
    if (paths !== "") {
      writeFileSync(list, paths);
      git([
        "--literal-pathspecs",
        "add",
        "-A",
        "-f",
        `--pathspec-from-file=${list}`,
        "--pathspec-file-nul",
      ]);
    }
    const configs = paths
      .split("\0")
      .filter((path) => CONFIG_NAMES.includes(posix.basename(path)))
      .flatMap((path) => configSources(top, prefix, path))
      .filter((path) => !leaves(path));
    // one git cannot add (it is in a submodule, or behind a linked directory) stays as HEAD has it
    for (const path of new Set(configs)) {
      git(["--literal-pathspecs", "add", "-f", "--", path], () => {});
    }
    const parent = head === null ? [] : ["-p", head];
    return git(["commit-tree", git(["write-tree"]), ...parent, "-m", "tree as scanned"]);
  } catch {
    return null;
  } finally {
    rmSync(index, { force: true });
    rmSync(list, { force: true });
  }
}

/**
 * Remember the tree the run's findings were first read on, from whichever source gave them. The
 * first one wins: a scan after an edit must not make the edit part of what was there before.
 */
export function recordTreeBeforeFix(session: ScanSession, cwd: string, tmpdir: string): void {
  if (session.treeBeforeFix === undefined) session.treeBeforeFix = snapshotTree(cwd, tmpdir);
}

/** `git grep` over the Terraform at `commit`; 1 is "no match", anything else is a failure. */
function grepSkips(cwd: string, commit: string, flags: string[]): string {
  let failed = false;
  // `-a`: a `.gitattributes` that calls Terraform binary must not hide a comment in it
  const out = gitExec(
    [
      "grep",
      "-iEa",
      "--no-textconv",
      "--full-name",
      ...flags,
      "-e",
      SKIP_TOKEN,
      commit,
      "--",
      ...TERRAFORM_SPECS,
    ],
    {
      cwd,
      log: false,
      onError: (r) => {
        failed = r.status !== 1;
      },
    },
  );
  if (failed) throw new Error("git grep could not read the skip comments");
  return out;
}

const normalToken = (token: string): string => token.trim().toLowerCase().replace(/\s+/g, " ");

/** How often each skip directive occurs in the Terraform at `commit`. */
function skipCounts(cwd: string, commit: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of grepSkips(cwd, commit, ["-ho"]).split("\n")) {
    const token = normalToken(line);
    if (token !== "") counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return counts;
}

function sourceOfToken(token: string): Source {
  if (token.startsWith("tflint")) return "tflint";
  return token.startsWith("trivy") || token.startsWith("tfsec") ? "trivy" : "checkov";
}

const isFileWide = (token: string): boolean => token.startsWith("tflint-ignore-file");

/** A block with skip comments for one scanner in it, right above it or over its whole file. */
interface SkippedBlock {
  file: string;
  /** the keyword and labels, which name the block */
  name: string;
  /** its text less the header, so a rename leaves it alone; spacing collapsed */
  body: string;
  tokens: string[];
}

const BLOCK_KEYWORDS = ["resource", "data", "module", "variable", "output", "provider", "locals"];

function blockAt(file: string, text: string, line: number, source: Source): SkippedBlock | null {
  let best: ReturnType<typeof parseBlocks>[number] | undefined;
  for (const block of parseBlocks(text, BLOCK_KEYWORDS)) {
    if (line < block.line || line > block.endLine) continue;
    if (!best || block.endLine - block.line < best.endLine - best.line) best = block;
  }
  if (!best) return null;
  const lines = text.split(/\r?\n/);
  let first = best.line - 1;
  while (first > 0 && /^\s*(#|\/\/)/.test(lines[first - 1] ?? "")) first -= 1;
  const above = lines.slice(first, best.line - 1);
  const own = lines.slice(best.line - 1, best.endLine).join("\n");
  const body = [...above, own.slice(own.indexOf("{"))].join("\n");
  const tokensIn = (some: string[]): string[] =>
    some
      .flatMap((l) => [...l.matchAll(new RegExp(SKIP_TOKEN, "gi"))])
      .map((m) => normalToken(m[0]))
      .filter((t) => sourceOfToken(t) === source);
  // one for the whole file covers the block wherever in the file it stands
  const tokens = [
    ...tokensIn(lines.slice(first, best.endLine)).filter((t) => !isFileWide(t)),
    ...tokensIn(lines).filter(isFileWide),
  ].sort();
  return {
    file,
    name: [best.keyword, ...best.labels].join("."),
    body: body.replace(/\s+/g, " ").trim(),
    tokens,
  };
}

/** Every block at `commit` that carries a skip comment for `source`, files from the repository's root. */
function skippedBlocks(cwd: string, commit: string, source: Source): SkippedBlock[] {
  const out: SkippedBlock[] = [];
  for (const named of grepSkips(cwd, commit, ["-lz"]).split("\0").filter(Boolean)) {
    const file = named.slice(commit.length + 1);
    const text = gitExec(["show", `${commit}:${file}`], { cwd, log: false });
    for (const block of parseBlocks(text, BLOCK_KEYWORDS)) {
      const found = blockAt(file, text, block.line, source);
      if (found && found.tokens.length > 0) out.push(found);
    }
  }
  return out;
}

/** What the block is, less its own name: `resource.aws_s3_bucket`, `module`. */
const kindOf = (block: SkippedBlock): string => block.name.split(".").slice(0, -1).join(".");

const sameTokens = (a: SkippedBlock, b: SkippedBlock): boolean =>
  a.tokens.join("\n") === b.tokens.join("\n");

/** What stands at `path` (from the repository's root) at `commit`. */
function entryAt(
  top: string,
  commit: string,
  path: string,
): { link: boolean; text: string } | null {
  const row = gitExec(["--literal-pathspecs", "ls-tree", "-z", commit, "--", path], {
    cwd: top,
    log: false,
  });
  if (row === "") return null;
  return {
    link: row.startsWith("120000"),
    text: gitExec(["show", `${commit}:${path}`], { cwd: top, log: false }),
  };
}

const sameText = (a: string, b: string): boolean =>
  a.replace(/\r\n/g, "\n").trim() === b.replace(/\r\n/g, "\n").trim();

/** Whether the file at `path`, or the file a link there leads to, differs from the one at `commit`. */
function fileTouched(top: string, commit: string, path: string, depth = 0): boolean {
  const st = lstatSync(join(top, path), { throwIfNoEntry: false });
  const before = entryAt(top, commit, path);
  if (!st || !before) return Boolean(st) !== Boolean(before);
  if (!st.isSymbolicLink()) {
    if (before.link || !st.isFile()) return true;
    return !sameText(readFileSync(join(top, path), "utf-8"), before.text);
  }
  const target = readlinkSync(join(top, path));
  if (!before.link || !sameText(target, before.text) || depth > 8) return true;
  const next = fromTop(top, posix.dirname(path), target);
  // out of the repository: the change being shipped cannot carry an edit there
  if (leaves(next)) return false;
  return fileTouched(top, commit, next, depth + 1);
}

/** The same for one step of `configSources`, which lists where a link leads as a step of its own. */
function stepTouched(top: string, commit: string, path: string): boolean {
  if (!lstatSync(join(top, path)).isSymbolicLink()) return fileTouched(top, commit, path);
  const before = entryAt(top, commit, path);
  return !before?.link || !sameText(readlinkSync(join(top, path)), before.text);
}

/** Whether the change added or altered a link, or a Terraform file too large to read skips in. */
function unreadableFileTouched(top: string, commit: string): boolean {
  const list = (args: string[]): string[] =>
    gitExec([...args, "--", ":(top)", NOT_DOWNLOADED], { cwd: top, log: false })
      .split("\0")
      .filter(Boolean);
  const changed = new Set([
    ...list(["diff", "--name-only", "--no-renames", "-z", commit]),
    ...list(["ls-files", "-z", "--others", "--exclude-standard"]),
  ]);
  return [...changed].some((path) => {
    const st = lstatSync(join(top, path), { throwIfNoEntry: false });
    if (!st) return false; // deleted: it hides nothing
    if (st.isSymbolicLink()) return fileTouched(top, commit, path);
    return /\.(tf|tofu)$/i.test(path) && st.size > MAX_FILE_BYTES;
  });
}

/**
 * Run the review against `commit`. The scan package reads a base only as an `origin/` tracking ref,
 * so the commit gets one of its own for as long as the review runs.
 */
async function withBase<T>(
  cwd: string,
  commit: string,
  run: (base: GateBase) => Promise<T>,
): Promise<T> {
  const name = `arkwarden-before-fix-${randomUUID()}`;
  const ref = `refs/remotes/origin/${name}`;
  gitExec(["update-ref", ref, commit], { cwd, log: false });
  try {
    return await run({ kind: "base", ref: name });
  } finally {
    gitExec(["update-ref", "-d", ref], { cwd, log: false, onError: () => {} });
  }
}

/**
 * The review writes the base's version of a config into the copy it scans, and git's version of a
 * link is the path it leads to, which no scanner can parse. Put what an untouched link leads to there,
 * unless that is outside the repository: it can be any file of the machine's.
 */
function withLinkedConfigs(
  scan: typeof runScanners,
  cwd: string,
  top: string,
  prefix: string,
  untouched: string[],
): typeof runScanners {
  return async (root, options) => {
    if (root !== cwd) {
      for (const file of untouched) {
        const dest = join(root, file);
        const st = statSync(join(cwd, file));
        if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
        if (placesOnTheWay(top, prefix, file).some(leaves)) continue;
        // a directory that is a link would take the write out of the copy
        if (realpathSync(dirname(dest)) !== join(realpathSync(root), dirname(file))) continue;
        rmSync(dest, { force: true });
        writeFileSync(dest, readFileSync(join(cwd, file), "utf-8"), { flag: "wx" });
      }
    }
    return scan(root, options);
  };
}

interface FixSuppressionParams {
  cwd: string;
  outcomes: ScannerOutcome[];
  options: RunScannersOptions;
  tmpdir: string;
  scan: typeof runScanners;
  session: ScanSession;
  requested: readonly string[];
  /** the branch the change is meant for: a skip already on it was reviewed there */
  targetBranch: string | undefined;
  read: (file: string) => string | null;
}

function targetCommit(p: FixSuppressionParams): string | null {
  return p.targetBranch ? commitOf(p.cwd, `refs/remotes/origin/${p.targetBranch}`) : null;
}

/** Whether the run saw this very finding open: the same rule, file and resource. */
function seenOpen(c: Concern, p: FixSuppressionParams): boolean {
  const sites = p.session.firstSitesByKey?.get(concernKeyOf(c));
  if (!sites) return false;
  const site = siteOf(c, p.read);
  return site === null || sites.has(site) || sites.has(null);
}

/**
 * Of what the review raised, what this change silenced. A finding the run saw open at that place is
 * always one, wherever the comment on it came from, and so is any once a scanner's config changed.
 * Of the rest, one is let through when
 *
 *   - its block had these skip comments before, under the same name or word for word but for the
 *     name, and no more copies of them exist now (a move or a rename), unless the run saw the rule
 *     open on a block of that name that has left its file: the comment is then on that one;
 *   - the target branch has the block with these comments, or the config that hides it (a merge
 *     brought it in);
 *   - its scanner has no more skips than before, the run has no open finding of its rule, and a block
 *     of its kind had these comments (one rewritten on its way into a module).
 */
function silencedByFix(
  raised: Concern[],
  p: FixSuppressionParams,
  before: string,
  config: { touched: boolean; merged: boolean },
): Concern[] {
  if (raised.length === 0) return [];
  const after = snapshotTree(p.cwd, p.tmpdir);
  if (after === null) throw new Error("the tree could not be read");
  const had = skipCounts(p.cwd, before);
  const grew = new Set<string>();
  for (const [token, count] of skipCounts(p.cwd, after)) {
    if (count > (had.get(token) ?? 0)) grew.add(token);
  }
  const grewFor = new Set([...grew].map(sourceOfToken));
  const target = targetCommit(p);
  const prefix = gitExec(["rev-parse", "--show-prefix"], { cwd: p.cwd, log: false });
  const top = gitExec(["rev-parse", "--show-toplevel"], { cwd: p.cwd, log: false });
  const cache = new Map<string, SkippedBlock[]>();
  const blocks = (commit: string, source: Source): SkippedBlock[] => {
    const key = `${commit} ${source}`;
    let found = cache.get(key);
    if (!found) {
      found = skippedBlocks(p.cwd, commit, source);
      cache.set(key, found);
    }
    return found;
  };
  const ruleOf = (c: Concern): string => `${c.source} ${c.rule_id}`;
  const open = [...(p.session.concernsById?.values() ?? [])];
  const openRules = new Set(open.map(ruleOf));
  /** the blocks the run saw the rule open on that are no longer in their file */
  const openAndGone = (rule: string): string[] =>
    open.flatMap((o) => {
      if (ruleOf(o) !== rule || o.location.line == null) return [];
      const file = prefix + o.location.file;
      const then = entryAt(top, before, file)?.text;
      const name = then && blockAt(file, then, o.location.line, o.source)?.name;
      if (!name) return [];
      const now = parseBlocks(p.read(o.location.file) ?? "", BLOCK_KEYWORDS);
      return now.some((b) => [b.keyword, ...b.labels].join(".") === name) ? [] : [name];
    });

  return raised.filter((c) => {
    if (config.touched || seenOpen(c, p)) return true;
    const text = p.read(c.location.file);
    const block =
      text === null || c.location.line == null
        ? null
        : blockAt(prefix + c.location.file, text, c.location.line, c.source);
    const counts = p.requested.includes(c.id) || grewFor.has(c.source) || openRules.has(ruleOf(c));
    if (!block || block.tokens.length === 0) {
      return config.merged ? p.requested.includes(c.id) : counts;
    }
    const alike = blocks(before, c.source).filter((b) => sameTokens(b, block));
    const here = (b: SkippedBlock): boolean =>
      b.name === block.name && posix.dirname(b.file) === posix.dirname(block.file);
    const movedHere =
      !block.tokens.some((t) => grew.has(t)) &&
      alike.some((b) => b.name === block.name || b.body === block.body) &&
      (alike.some(here) || !openAndGone(ruleOf(c)).includes(block.name));
    const onTarget =
      target !== null &&
      blocks(target, c.source).some(
        (b) => b.file === block.file && b.name === block.name && sameTokens(b, block),
      );
    if (movedHere || onTarget) return false;
    const rewritten =
      !block.tokens.some(isFileWide) && alike.some((b) => kindOf(b) === kindOf(block));
    return counts || !rewritten;
  });
}

export interface FixSuppressions {
  /**
   * The outcomes with every finding the fix silenced back among its scanner's. A scanner whose
   * suppressions could not be checked is reported as not run, so nothing of its is called fixed;
   * what it did find stays, so a new defect is still seen.
   */
  outcomes: ScannerOutcome[];
  /** the findings the fix silenced */
  silenced: Concern[];
  /** the scanners whose suppressions could not be checked */
  unchecked: Source[];
  /**
   * False when the tree is in a repository but its state before the fix could not be kept, so a new
   * defect that came with its own skip comment would go unseen.
   */
  compared: boolean;
}

/** The re-scan's outcomes with what the fix silenced put back. */
export async function restoreSilencedFindings(p: FixSuppressionParams): Promise<FixSuppressions> {
  let raised: Concern[] = [];
  let unchecked: SuppressionReview["unchecked"] = [];
  let compared = true;
  try {
    const before = p.session.treeBeforeFix ?? null;
    if (before === null) {
      // no source of findings came first, or the tree is in no repository: nothing says which skips
      // are new, so only a finding the run asked about or saw open there can be told to be hidden
      const review = await reviewScannerSuppressions(p.cwd, p.outcomes, p.options, p.tmpdir, {
        base: { kind: "none-trusted" },
        scan: p.scan,
      });
      raised = (review?.reraised ?? []).filter((c) => p.requested.includes(c.id) || seenOpen(c, p));
      unchecked = review?.unchecked ?? [];
      compared = !inRepository(p.cwd);
    } else {
      const top = gitExec(["rev-parse", "--show-toplevel"], { cwd: p.cwd, log: false });
      const prefix = gitExec(["rev-parse", "--show-prefix"], { cwd: p.cwd, log: false });
      const kept = gitExec(["ls-tree", "-r", "-z", before], { cwd: p.cwd, log: false })
        .split("\0")
        .filter((row) => CONFIG_NAMES.includes(posix.basename(row.slice(row.indexOf("\t") + 1))))
        .map((row) => ({
          link: row.startsWith("120000"),
          file: row.slice(row.indexOf("\t") + 1),
        }))
        .filter(({ file }) => existsSync(join(p.cwd, file)));
      const configs = kept.filter(({ file }) => !fileTouched(top, before, prefix + file));
      const linked = configs.filter((c) => c.link).map((c) => c.file);
      const review = await withBase(p.cwd, before, (base) =>
        reviewScannerSuppressions(p.cwd, p.outcomes, p.options, p.tmpdir, {
          base,
          scan: withLinkedConfigs(p.scan, p.cwd, top, prefix, linked),
        }),
      );
      if (review) {
        const target = targetCommit(p);
        // the review sees neither what a linked config names nor what lies above the scanned directory
        const sourcesOf = (some: typeof kept): string[] =>
          review.configApplies
            ? some.flatMap((c) => configSources(top, prefix, prefix + c.file))
            : [];
        // nothing kept what such a file said before, and an edit of it is in no diff
        const outside = sourcesOf(kept).find(leaves);
        if (outside) {
          throw new Error(`a scanner config reads ${outside}, which is outside the repository`);
        }
        const unseen = sourcesOf(configs).find(
          (file) =>
            !review.configChanged.some((seen) => prefix + seen === file) &&
            stepTouched(top, before, file),
        );
        if (unseen) throw new Error(`the change edits ${unseen}, which a scanner config names`);
        const changed = review.configApplies
          ? review.configChanged.filter((file) => fileTouched(top, before, prefix + file))
          : [];
        // one that is what the target branch has was reviewed there, like a skip comment on it
        const configTouched = changed.some(
          (file) => target === null || fileTouched(top, target, prefix + file),
        );
        raised = silencedByFix(
          review.reraised.filter((c) => !DOWNLOADED.test(c.location.file)),
          p,
          before,
          { touched: configTouched, merged: changed.length > 0 && !configTouched },
        );
        // what it cannot read was like that before, and the change touched no suppression
        const untouched =
          changed.length === 0 &&
          review.addedSkips.every((site) => DOWNLOADED.test(site)) &&
          !unreadableFileTouched(top, before);
        const failed = (reason: string): boolean => reason.startsWith("the re-scan without");
        unchecked = review.unchecked.filter((u) => failed(u.reason) || !untouched);
      }
    }
  } catch (error) {
    const reason = `whether this change silenced its findings could not be checked (${error instanceof Error ? error.message : String(error)})`;
    log.warning(`» ${reason}`);
    raised = [];
    unchecked = p.outcomes
      .filter((o) => o.ran && ["checkov", "trivy", "tflint"].includes(o.source))
      .map((o) => ({ source: o.source, reason }));
  }
  const outcomes = p.outcomes.map((o): ScannerOutcome => {
    const blind = unchecked.find((u) => u.source === o.source);
    if (blind) return { ...o, ran: false, skipped_reason: `not judged: ${blind.reason}` };
    const back = raised.filter((c) => c.source === o.source);
    return back.length > 0 ? { ...o, concerns: [...o.concerns, ...back] } : o;
  });
  return { outcomes, silenced: raised, unchecked: unchecked.map((u) => u.source), compared };
}
