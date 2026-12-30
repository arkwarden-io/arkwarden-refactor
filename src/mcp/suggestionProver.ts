/**
 * The suggestion prover: a review suggestion becomes committable only once a
 * re-scan has shown it works.
 *
 * Each candidate replaces lines [startLine, line] of one file with its text,
 * exactly as GitHub would on commit. The replacements are applied to a scratch
 * worktree of the reviewed commit, never to the checkout, and the tree is
 * scanned before and after with the full gate scanner set — fmt, validate,
 * tflint, trivy, checkov and the native rules — so "formats, validates and
 * clears the finding" is one comparison rather than three. A suggestion is
 * proven when its finding is gone and nothing new appeared: the same ✗→✓ rule
 * remediation holds its own fixes to.
 *
 * All candidates are tried together first, which costs one extra scan. Only if
 * that batch introduces something are they retried one at a time (bounded),
 * so one bad suggestion cannot sink the good ones.
 *
 * Fails closed: anything that cannot be checked — a LEFT-side anchor, an
 * overlapping range, a missing file, a scan error — is unproven, never proven.
 */
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import {
  bareRuleOf,
  type Concern,
  checkOutDetached,
  computeScanDelta,
  type DeltaFinding,
  relativeToPrefix,
  repoFileReader,
  scanPrefix,
} from "#app/scan/index";
import { log } from "#app/utils/cli";

export interface SuggestionCandidate {
  /** caller's index, echoed on the result */
  index: number;
  /** repo-relative path, as the review comment names it */
  path: string;
  startLine: number;
  line: number;
  side: "LEFT" | "RIGHT";
  suggestion: string;
  /** the introduced finding the suggestion claims to fix */
  finding: DeltaFinding;
}

export interface SuggestionProof {
  index: number;
  proven: boolean;
  /** one sentence for the author */
  reason: string;
}

/** Candidates retried one by one when the batch introduces a finding. */
const MAX_SINGLE_PROOFS = 4;

export interface ProverDeps {
  /** a gate-configured scan of the tree at `cwd`, ACTIVE concerns only, covering
   *  at least the root modules that `files` (relative to `cwd`) reach */
  scan: (cwd: string, files: string[]) => Promise<Concern[]>;
}

/**
 * Prove `candidates` against the commit checked out in `repoCwd`. `prefix` is
 * the scan directory relative to the repo root (`git rev-parse --show-prefix`),
 * so a review run from a subdirectory scans the same subtree.
 */
export async function proveSuggestions(
  input: { repoCwd: string; tmpdir: string; candidates: SuggestionCandidate[] },
  deps: ProverDeps,
): Promise<SuggestionProof[]> {
  const out = new Map<number, SuggestionProof>();
  const prefix = scanPrefix(input.repoCwd);
  let ready: SuggestionCandidate[] = [];
  for (const c of input.candidates) {
    const problem = unprovable(c, input.candidates, prefix);
    if (problem) out.set(c.index, { index: c.index, proven: false, reason: problem });
    else ready.push(c);
  }
  if (ready.length === 0) return input.candidates.map((c) => out.get(c.index) as SuggestionProof);

  const scratch = await checkOutDetached({
    cwd: input.repoCwd,
    ref: "HEAD",
    tmp: input.tmpdir,
    label: "suggestion-proof",
  });
  if (!scratch) {
    for (const c of ready) {
      out.set(c.index, {
        index: c.index,
        proven: false,
        reason: "no scratch copy of the reviewed commit could be made.",
      });
    }
    return input.candidates.map((c) => out.get(c.index) as SuggestionProof);
  }
  const worktree = scratch.root;
  const scanCwd = scratch.cwd;
  // a link in the reviewed commit would carry the write out of the scratch copy
  const writable: SuggestionCandidate[] = [];
  for (const c of ready) {
    if (isPlainFileIn(worktree, c.path)) writable.push(c);
    else {
      out.set(c.index, {
        index: c.index,
        proven: false,
        reason: "its file is not a regular file of the reviewed commit.",
      });
    }
  }
  ready = writable;
  // a suggestion can change findings only in the roots its file reaches, so
  // both sides of each comparison scan those
  const files = [...new Set(ready.map((c) => relativeToPrefix(c.path, prefix) ?? c.path))];
  try {
    if (ready.length === 0) return input.candidates.map((c) => out.get(c.index) as SuggestionProof);
    const before = await deps.scan(scanCwd, files);
    // review paths are repo-relative; concern paths are relative to the scan dir
    const pristine = snapshot(worktree, prefix, ready);
    const judge = async (subset: SuggestionCandidate[]) => {
      restore(worktree, prefix, pristine);
      for (const [path, group] of groupByPath(subset)) apply(worktree, path, group);
      const after = await deps.scan(scanCwd, files);
      return {
        after,
        delta: computeScanDelta({
          base: before,
          head: after,
          readBase: (rel) => pristine.get(rel) ?? repoFileReader(scanCwd)(rel),
          readHead: repoFileReader(scanCwd),
        }),
      };
    };

    const batch = await judge(ready);
    if (batch.delta.introduced.length === 0) {
      for (const c of ready) out.set(c.index, verdict(c, batch.delta.resolved, []));
    } else {
      ready.forEach((c, i) => {
        if (i >= MAX_SINGLE_PROOFS) {
          out.set(c.index, {
            index: c.index,
            proven: false,
            reason:
              "applied together, the suggestions introduced a new finding, and this one was not re-checked on its own.",
          });
        }
      });
      for (const c of ready.slice(0, MAX_SINGLE_PROOFS)) {
        const single = await judge([c]);
        out.set(c.index, verdict(c, single.delta.resolved, single.delta.introduced));
      }
    }
  } catch (error) {
    log.warning(`» suggestion prover: re-scan failed, suggestions stay unproven — ${error}`);
    for (const c of ready) {
      if (!out.has(c.index)) {
        out.set(c.index, { index: c.index, proven: false, reason: "the re-scan could not run." });
      }
    }
  } finally {
    scratch.close();
  }
  return input.candidates.map((c) => out.get(c.index) as SuggestionProof);
}

function unprovable(
  c: SuggestionCandidate,
  all: SuggestionCandidate[],
  prefix: string,
): string | null {
  if (!isRepoRelativePath(c.path)) {
    return "its path is not a plain path inside the repository.";
  }
  if (relativeToPrefix(c.path, prefix) === null) {
    return "its file lies outside the scanned directory.";
  }
  if (c.side !== "RIGHT")
    return "it anchors on the old side of the diff, so there is nothing to apply it to.";
  if (c.startLine > c.line || c.startLine < 1) return "its line range is invalid.";
  const overlaps = all.some(
    (o) => o !== c && o.path === c.path && o.startLine <= c.line && c.startLine <= o.line,
  );
  if (overlaps) return "it overlaps another suggestion on the same lines.";
  return null;
}

/** Normalised and repo-relative: no `..`, not absolute, nothing of git's own. */
function isRepoRelativePath(path: string): boolean {
  if (posix.isAbsolute(path) || path.includes("\\") || path.includes("\0")) return false;
  return (
    posix.normalize(path) === path &&
    path.split("/").every((part) => part !== ".." && part.toLowerCase() !== ".git")
  );
}

/** Whether `path` under `root` is a regular file reached through real directories only. */
function isPlainFileIn(root: string, path: string): boolean {
  const parts = path.split("/");
  let current = root;
  try {
    return parts.every((part, i) => {
      current = join(current, part);
      const entry = lstatSync(current);
      return i === parts.length - 1 ? entry.isFile() : entry.isDirectory();
    });
  } catch {
    return false;
  }
}

function verdict(
  c: SuggestionCandidate,
  resolved: DeltaFinding[],
  introduced: DeltaFinding[],
): SuggestionProof {
  const target = c.finding;
  const cleared = resolved.some(
    (r) =>
      r.concern.source === target.concern.source &&
      bareRuleOf(r.concern.source, r.concern.rule_id) ===
        bareRuleOf(target.concern.source, target.concern.rule_id) &&
      posix.dirname(r.concern.location.file) === posix.dirname(target.concern.location.file) &&
      r.address === target.address,
  );
  if (introduced.length > 0) {
    const first = introduced[0]?.concern;
    return {
      index: c.index,
      proven: false,
      reason: `the re-scan found a new finding once it was applied (${first?.rule_id} in ${first?.location.file}).`,
    };
  }
  if (!cleared) {
    return {
      index: c.index,
      proven: false,
      reason: `the re-scan still reports ${target.concern.rule_id} once it is applied.`,
    };
  }
  return {
    index: c.index,
    proven: true,
    reason: `the re-scan no longer reports ${target.concern.rule_id} and found nothing new.`,
  };
}

function groupByPath(cs: SuggestionCandidate[]): Map<string, SuggestionCandidate[]> {
  const m = new Map<string, SuggestionCandidate[]>();
  for (const c of cs) m.set(c.path, [...(m.get(c.path) ?? []), c]);
  return m;
}

/** The original text of every file a candidate touches, keyed by scan-relative path. */
function snapshot(
  worktree: string,
  prefix: string,
  cs: SuggestionCandidate[],
): Map<string, string> {
  const m = new Map<string, string>();
  for (const c of cs) {
    const rel = relativeToPrefix(c.path, prefix) ?? c.path;
    if (!m.has(rel)) m.set(rel, readFileSync(join(worktree, c.path), "utf-8"));
  }
  return m;
}

function restore(worktree: string, prefix: string, pristine: Map<string, string>): void {
  for (const [rel, text] of pristine) writeFileSync(join(worktree, prefix, rel), text);
}

/** Replace each candidate's line range, bottom-up so earlier ranges keep their numbers. */
function apply(worktree: string, path: string, cs: SuggestionCandidate[]): void {
  const file = join(worktree, path);
  const text = readFileSync(file, "utf-8");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  for (const c of [...cs].sort((a, b) => b.startLine - a.startLine)) {
    lines.splice(c.startLine - 1, c.line - c.startLine + 1, ...c.suggestion.split(/\r?\n/));
  }
  writeFileSync(file, lines.join(eol));
}
