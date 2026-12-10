import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isPathAllowed } from "@arkwarden/sandbox/glob";
import { type } from "arktype";
import { resolveAllowedPaths } from "#app/mcp/guardrails";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk, toolSkip } from "#app/mcp/shared";
import { arkwardenImportFolder, type Folder, type FoldGroup } from "#app/mcp/terraform/folder";
import { blame, describeChanges, foldSummary } from "#app/mcp/terraform/foldPlan";
import { runPlanForRun } from "#app/mcp/terraform/tools/plan";
import { notRunReason, untrustedTreeReason } from "#app/mcp/terraform/treeTrust";
import { log } from "#app/utils/cli";

const TerraformFoldForEachParams = type({
  "dir?": type.string.describe(
    "the Terraform root (or module) directory to fold, relative to the workspace root; default the workspace root. Call once per root — `terraform_roots` lists them",
  ),
  "groups?": type.string
    .array()
    .describe(
      "the groups to fold, by the `address` a `dry_run` reported (e.g. `aws_sqs_queue.queues`); omit to fold every group the engine proposes. This is the choice the tool leaves to you: fold what a reviewer would want as one `for_each`, leave what is only alike by accident",
    ),
  "dry_run?": type.boolean.describe(
    "report the groups the engine would fold (and what it leaves alone, with why) and write nothing; the first call to make",
  ),
});

export type TerraformFoldForEachInput = typeof TerraformFoldForEachParams.infer;

/**
 * How many times a plan that blames some groups is read again with those groups
 * left out. Each round costs a plan, and a repository where every round blames a
 * new group is one where the fold is not the clean no-op it needs to be.
 */
const MAX_ROUNDS = 3;

/** the two seams: the engine, and the plan that proves what it did. */
export interface FoldRunners {
  folder: Folder;
  plan: (ctx: LocalToolContext) => Promise<Record<string, any>>;
}

const realRunners: FoldRunners = {
  folder: arkwardenImportFolder(),
  plan: (ctx) => runPlanForRun(ctx),
};

type PathPolicyContext = Parameters<typeof resolveAllowedPaths>[0];

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** the real path of `path`, or of its nearest existing parent with the missing tail put back. */
function realPathOrParent(path: string): string {
  const tail: string[] = [];
  let cur = path;
  for (;;) {
    try {
      return join(realpathSync(cur), ...tail.reverse());
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return path;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

/**
 * Why the engine may not write `files` (relative to `dir`), or nothing: a symlink anywhere on
 * the way to one, a real path outside the workspace, or one the run's write policy does not admit.
 * The policy is checked on the REAL path, so a link inside the workspace cannot name an allowed
 * path that is really another.
 */
function unsafeFiles(
  dir: string,
  files: readonly string[],
  cwd: string,
  allowed: string[],
): string[] {
  const out: string[] = [];
  for (const f of files) {
    const target = join(dir, f);
    let at = dir;
    let link: string | undefined;
    for (const part of f.split(/[\\/]/).filter(Boolean)) {
      at = join(at, part);
      if (isSymlink(at)) {
        link = relative(dir, at);
        break;
      }
    }
    if (link !== undefined) {
      out.push(`${f} (\`${link}\` is a symlink)`);
      continue;
    }
    const real = realPathOrParent(target);
    const rel = relative(cwd, real);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      out.push(`${f} (resolves outside the workspace)`);
    } else if (!isPathAllowed(toPosix(rel), allowed)) {
      out.push(`${f} (resolves to ${toPosix(rel)}, outside the allowed paths)`);
    }
  }
  return out;
}

/** every entry under `dir` with what changes when it is written, links not followed. */
function listing(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (abs: string) => {
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      if (e.name === ".terraform" || e.name === ".git") continue;
      const path = join(abs, e.name);
      const st = lstatSync(path);
      out.set(
        toPosix(relative(dir, path)),
        `${e.isSymbolicLink() ? "link" : e.isDirectory() ? "dir" : "file"}:${st.size}:${st.mtimeMs}:${st.ino}`,
      );
      if (e.isDirectory()) walk(path);
    }
  };
  walk(dir);
  return out;
}

/** a directory's files as they are now, so a fold the plan does not accept can be undone exactly. */
class Snapshot {
  private readonly before = new Map<string, string | null>();
  private readonly dir: string;

  constructor(dir: string, names: readonly string[]) {
    this.dir = dir;
    for (const name of names) {
      const path = join(dir, name);
      this.before.set(name, existsSync(path) ? readFileSync(path, "utf8") : null);
    }
  }

  names(): ReadonlySet<string> {
    return new Set(this.before.keys());
  }

  restore(): void {
    for (const [name, content] of this.before) {
      const path = join(this.dir, name);
      // never write through a link the engine (or anything else) put there
      if (isSymlink(path)) rmSync(path, { force: true });
      if (content === null) {
        rmSync(path, { force: true });
        continue;
      }
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
  }
}

/** is `root` (a plan root, "." for the top one) `dir` or an ancestor of it */
const covers = (root: string, dir: string) =>
  root === "." || dir === root || dir.startsWith(`${root}/`);

/**
 * Why a plan with no changes does not prove the fold, or undefined when it does: it must have
 * planned the root that holds `dir`, skipped none that touches it, seen at least as many moves as
 * the fold made, and called itself a pure-move plan.
 */
function proofGap(
  plan: Record<string, any>,
  relDir: string,
  made: number,
  moved: number,
): string | undefined {
  const planned: string[] = Array.isArray(plan.roots_planned) ? plan.roots_planned.map(String) : [];
  const skipped: { dir: string; reason?: string }[] = Array.isArray(plan.roots_skipped)
    ? plan.roots_skipped.map((r: any) => ({ dir: String(r?.dir ?? "."), reason: r?.reason }))
    : [];
  const hit = skipped.find((r) => covers(r.dir, relDir) || covers(relDir, r.dir));
  if (hit) {
    return `the root ${hit.dir} was not planned${hit.reason ? ` (${hit.reason})` : ""}`;
  }
  if (!planned.some((r) => covers(r, relDir))) {
    return `no planned root contains ${relDir} (planned: ${planned.join(", ") || "none"})`;
  }
  if (moved < made) {
    return `it shows ${moved} move(s) and the fold made ${made}, so some resources were not in the state it read`;
  }
  if (plan.refactor_safe !== true) return "it is not a pure-move plan (refactor_safe is not true)";
  return undefined;
}

export async function runFoldForEach(
  ctx: LocalToolContext,
  params: TerraformFoldForEachInput,
  runners: FoldRunners = realRunners,
) {
  const cwd = realpathSync(resolve(ctx.payload.cwd ?? process.cwd()));
  const inside = (abs: string) => {
    const rel = relative(cwd, abs);
    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };
  const requested = resolve(cwd, params.dir ?? ".");
  if (isSymlink(requested)) {
    throw new Error(
      `terraform_fold_for_each: \`dir\` must not be a symlink (got ${params.dir}); name the real directory`,
    );
  }
  const dir = existsSync(requested) ? realpathSync(requested) : requested;
  if (!inside(dir)) {
    throw new Error(
      `terraform_fold_for_each: \`dir\` must stay inside the workspace (got ${params.dir})`,
    );
  }
  const relDir = toPosix(relative(cwd, dir)) || ".";
  if (!existsSync(dir)) return toolSkip("no_terraform_files", `no directory ${relDir}`);

  // what the engine would do, and nothing written: the whole answer for a dry run,
  // and the proposal a real run chooses from.
  const proposal = runners.folder({ dir, dryRun: true });
  if (!proposal.ok) return toolSkip(proposal.code, proposal.detail);
  const proposed = proposal.report;

  if (params.dry_run) {
    return toolOk({
      dry_run: true,
      dir: relDir,
      groups: proposed.groups,
      moves: proposed.moves.length,
      left_alone: proposed.notes,
      next:
        proposed.groups.length === 0
          ? "nothing to fold in this directory"
          : "call terraform_fold_for_each again without dry_run (and `groups`, to fold only some): it folds, plans, and keeps only what the plan shows as moves",
    });
  }
  if (proposed.groups.length === 0) {
    return toolSkip(
      "nothing_to_fold",
      `no resource in ${relDir} has two others like it that differ only in values it can write as a for_each` +
        (proposed.notes.length > 0 ? `: ${proposed.notes.join("; ")}` : ""),
    );
  }

  // The plan is the proof, and a plan runs the tree's providers: nothing is
  // written on a tree that must not be executed, rather than written and unproven.
  if (untrustedTreeReason() !== undefined) {
    return toolSkip("tree_untrusted", notRunReason("`terraform plan`"));
  }

  const known = new Map(proposed.groups.map((g) => [g.address, g]));
  const chosen = params.groups ?? proposed.groups.map((g) => g.address);
  const unknown = chosen.filter((a) => !known.has(a));
  if (unknown.length > 0) {
    throw new Error(
      `terraform_fold_for_each: no such group: ${unknown.join(", ")}. The engine proposes: ${[...known.keys()].join(", ")}`,
    );
  }
  let selected = [...new Set(chosen)];
  if (selected.length === 0) {
    return toolSkip("nothing_to_fold", "`groups` is empty, so there is nothing to fold");
  }

  const allowed = resolveAllowedPaths(ctx as unknown as PathPolicyContext);
  const rejected: { address: string; reason: string }[] = [];

  for (let round = 1; round <= MAX_ROUNDS && selected.length > 0; round++) {
    // what this selection would write, checked against the run's write policy
    // BEFORE a byte is written: the engine writes the files itself, outside the
    // agent's edit tools.
    const preview = runners.folder({ dir, dryRun: true, only: selected });
    if (!preview.ok) return toolSkip(preview.code, preview.detail);
    const violations = unsafeFiles(dir, preview.report.files, cwd, allowed);
    if (violations.length > 0) {
      throw new Error(
        `terraform_fold_for_each refused: the fold would write files outside the allowed paths [${allowed.join(", ")}], or through a symlink. ` +
          "Narrow `groups` or widen allowed_paths for this run:\n" +
          violations.map((v) => `  - ${join(relDir, v)}`).join("\n"),
      );
    }

    const snapshot = new Snapshot(dir, preview.report.files);
    const listed = listing(dir);
    const written = runners.folder({ dir, dryRun: false, only: selected });
    if (!written.ok) {
      snapshot.restore();
      return toolSkip(written.code, written.detail);
    }
    const stray = written.report.files.filter((f) => !snapshot.names().has(f));
    if (stray.length > 0) {
      snapshot.restore();
      throw new Error(
        `terraform_fold_for_each: the engine wrote files it had not announced (${stray.join(", ")}); the announced ones were restored — remove the others and report this`,
      );
    }
    // the engine's own word is not the proof: look at the disk. A file that became a link, or a
    // path outside the announced ones that was added, changed or removed, undoes the fold.
    const after = listing(dir);
    const touched = [...new Set([...listed.keys(), ...after.keys()])].filter(
      (p) => listed.get(p) !== after.get(p) && !snapshot.names().has(p),
    );
    const relinked = unsafeFiles(dir, [...snapshot.names()], cwd, allowed);
    if (touched.length > 0 || relinked.length > 0) {
      snapshot.restore();
      throw new Error(
        "terraform_fold_for_each refused: the engine's write went beyond what it announced; the announced files were restored — check the others and report this" +
          [...touched.map((t) => `${t} (not announced)`), ...relinked]
            .map((v) => `\n  - ${join(relDir, v)}`)
            .join(""),
      );
    }

    const plan = await runners.plan(ctx);
    if (plan.ok !== true || plan.ran === false) {
      snapshot.restore();
      return {
        ...toolSkip(
          "plan_unavailable",
          `the fold is only kept when a plan shows nothing but moves, and no plan could be run: ${plan.detail ?? plan.skipped_reason ?? "unknown reason"}. The files are as they were.`,
        ),
        reverted: true,
      };
    }

    const changes: { address: string; action: string }[] = plan.changed ?? [];
    const counts = {
      add: Number(plan.to_add) || 0,
      change: Number(plan.to_change) || 0,
      destroy: Number(plan.to_destroy) || 0,
    };
    const clean = changes.length === 0 && counts.add + counts.change + counts.destroy === 0;
    const folded = selected.map((a) => known.get(a) as FoldGroup);

    const moved = Number(plan.moved_count) || 0;
    // a plan with no changes only proves the fold when it covered it
    const gap = clean ? proofGap(plan, relDir, written.report.moves.length, moved) : undefined;
    if (clean && gap !== undefined) {
      snapshot.restore();
      const why = `the plan shows no changes but does not prove the fold: ${gap}`;
      for (const g of folded) rejected.push({ address: g.address, reason: why });
      selected = [];
      break;
    }

    if (clean) {
      const accepted = folded;
      log.info(
        `» terraform_fold_for_each: ${accepted.length} group(s) kept in ${relDir} (${moved} moved)`,
      );
      return toolOk({
        accepted: true,
        dir: relDir,
        accepted_groups: accepted,
        rejected_groups: rejected,
        moves: written.report.moves.filter((m) =>
          accepted.some((g) => m.to.startsWith(`${g.address}[`)),
        ),
        left_alone: written.report.notes,
        files_changed: written.report.files,
        plan: {
          moved_count: moved,
          refactor_safe: plan.refactor_safe === true,
          to_add: counts.add,
          to_change: counts.change,
          to_destroy: counts.destroy,
        },
        pr_summary: foldSummary({
          accepted,
          moves: written.report.moves,
          rejected,
          plan: { moved, ...counts },
        }),
        next:
          plan.refactor_safe === true
            ? "the plan shows only moves and is recorded as the proof: run terraform_validate, then `terraform fmt`, then push. Do NOT run terraform_equivalence_check for this change (it compares resource counts, which a fold changes by design); put `pr_summary` under `## Plan proof`"
            : "the plan shows no change at all but also no moves, so the resources are not in the state this plan read: it cannot prove the moved blocks do what they say. Say so in the PR and do not claim a proof",
      });
    }

    // not clean: undo it, and see which groups the plan blames
    snapshot.restore();
    const { byGroup, unattributed } = blame(changes, folded);
    if (unattributed.length > 0 || byGroup.size === 0) {
      const why =
        unattributed.length > 0
          ? `the plan shows changes that are none of the folded resources': ${describeChanges(unattributed)}`
          : `the plan shows +${counts.add} ~${counts.change} -${counts.destroy} that it does not say which resources it is for`;
      for (const g of folded) rejected.push({ address: g.address, reason: why });
      selected = [];
      break;
    }
    for (const [address, group] of byGroup) {
      rejected.push({
        address,
        reason: `a plan of the fold shows more than moves: ${describeChanges(group)}`,
      });
    }
    selected = selected.filter((a) => !byGroup.has(a));
  }

  // every round that did not end in a kept fold put the files back, so what is
  // left is the tree as it was.
  for (const a of selected) {
    rejected.push({
      address: a,
      reason: `a plan still showed more than moves after ${MAX_ROUNDS} tries without the groups above`,
    });
  }
  log.info(`» terraform_fold_for_each: nothing kept in ${relDir} (${rejected.length} rejected)`);
  return toolOk({
    accepted: false,
    reverted: true,
    dir: relDir,
    accepted_groups: [],
    rejected_groups: rejected,
    left_alone: proposed.notes,
    pr_summary: foldSummary({
      accepted: [],
      moves: [],
      rejected,
      plan: { moved: 0, add: 0, change: 0, destroy: 0 },
    }),
    next: "no fold was kept and the files are as they were: open no fold PR; name the groups and why in report_progress",
  });
}

export function TerraformFoldForEachTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_fold_for_each",
    description:
      "Fold three or more same-type resources of one file that differ only in literal values (a dozen " +
      "`aws_sqs_queue` blocks, say) into ONE resource with a `for_each`, keys = their old labels, what " +
      "differs in a local, references rewritten and a `moved {}` block per resource — done by the " +
      "arkwarden-import engine, deterministically; you only choose WHICH groups. Behaviour-preserving, and " +
      "PROVEN by a plan: the tool folds, runs `terraform plan`, and keeps a group only when the plan shows " +
      "nothing but moves — a group the plan blames (an update, a replace, a create) is put back as it was " +
      "and the plan read again, and when no plan can be run nothing is kept. Start with `dry_run: true` " +
      "to see the proposed groups and what the engine leaves alone (with why); then call again, with " +
      "`groups` to fold only some. Returns `accepted_groups`, `rejected_groups` with the plan's reason, " +
      "and `pr_summary`, the `## Plan proof` section of the PR body. Needs `arkwarden-import` on PATH and " +
      "cloud credentials for the plan; bounded by the run's allowed_paths before it writes.",
    parameters: TerraformFoldForEachParams,
    mutates: true,
    reach: "local",
    execute: execute(async (params: TerraformFoldForEachInput) => runFoldForEach(ctx, params)),
  });
}
