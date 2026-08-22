/**
 * Getting the two trees the proof compares: the BEFORE tree out of git, and the
 * AFTER tree off disk.
 *
 * This is the only part of the refactor engine that touches the filesystem or
 * runs a subprocess, and it is deliberately the thinnest part. Everything it
 * returns is a plain `SourceFile[]`, so every layer above it is pure and can be
 * tested against a literal tree with no repository at all.
 *
 * DEGRADING IS THE CONTRACT. A missing ref, an unavailable git, a base sha that
 * cannot be resolved — each returns null or an empty tree rather than throwing.
 * The caller then reports that it has no baseline, which is a true statement;
 * a thrown error inside a scan would lose the findings that had already been
 * gathered.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LocalToolContext } from "#app/mcp/localContext";
import { walkTfFiles } from "#app/mcp/modules";
import { run } from "#app/mcp/terraform/subprocess";
import type { SourceFile } from "#app/mcp/terraform/tree";

/** read the `.tf`/`.tfvars` tree at a git ref into memory (the before-state).
 * Returns null when the ref or git is unavailable (degrade to "no baseline"). */
export function readTreeAtRef(cwd: string, ref: string): SourceFile[] | null {
  const list = run("git", ["ls-tree", "-r", "--name-only", ref], cwd);
  if (list.status !== 0) return null;
  const files: SourceFile[] = [];
  for (const raw of list.stdout.split("\n")) {
    const path = raw.trim().replace(/\\/g, "/");
    if (!path.endsWith(".tf") && !path.endsWith(".tfvars")) continue;
    const show = run("git", ["show", `${ref}:${path}`], cwd);
    if (show.status === 0) files.push({ path, hcl: show.stdout });
  }
  return files;
}

/** read the working-tree `.tf`/`.tfvars` files on disk (the after-state) —
 * the working tree, including the agent's uncommitted edits. */
export function readWorkingTree(cwd: string): SourceFile[] {
  const files: SourceFile[] = [];
  for (const rel of walkTfFiles(cwd)) {
    if (!rel.endsWith(".tf") && !rel.endsWith(".tfvars")) continue;
    try {
      files.push({
        path: rel.replace(/\\/g, "/"),
        hcl: readFileSync(join(cwd, rel), "utf8"),
      });
    } catch {
      /* skip unreadable file */
    }
  }
  return files;
}

/** the mode that remediates AND refactors on one branch — its refactor half is
 * measured against the COMMITTED fix, not the run-start commit (see below). */
const REMEDIATE_AND_REFACTOR_MODE = "RemediateAndRefactor";

/** resolve the commit the refactor's equivalence is measured against. Normally
 * the run-start commit (mirrors guardrails.runStartSha), so the before-tree is
 * exactly the state this run began from. In the combined Remediate+Refactor mode
 * the remediation fix is COMMITTED before the refactor begins, so the baseline is
 * that post-fix commit (the current HEAD): the fix's argument changes are the
 * refactor's starting point and must NOT be counted against its equivalence. */
export function resolveBaseSha(ctx: LocalToolContext, cwd: string): string | null {
  if (ctx.toolState.selectedMode === REMEDIATE_AND_REFACTOR_MODE) {
    const r = run("git", ["rev-parse", "HEAD"], cwd);
    return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  }
  const head = ctx.toolState.initialHead;
  if (!head) return null;
  const ref = head.kind === "branch" ? head.name : head.sha;
  const r = run("git", ["rev-parse", ref], cwd);
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** files changed (tracked) between the base commit and the working tree. */
export function changedFilesSinceBase(cwd: string, base: string): string[] {
  const r = run("git", ["diff", "--name-only", base], cwd);
  if (r.status !== 0) return [];
  return r.stdout
    .split("\n")
    .map((l) => l.trim().replace(/\\/g, "/"))
    .filter(Boolean);
}
