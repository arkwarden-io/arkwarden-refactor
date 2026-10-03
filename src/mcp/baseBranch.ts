import { $ } from "@infraweaver-io/sandbox/shell";
import type { ToolState } from "#app/toolState";
import type { RunContextData } from "#app/utils/cloud/runContextData";
import type { ResolvedPayload } from "#app/utils/config/payload";

/**
 * The branch a run's change is proposed into. Its own module because three
 * places need the same answer and must never disagree: the PR tools (where the
 * PR goes), `terraform_change_summary` (what the change is measured against)
 * and the push guardrail that refuses a change an open PR already proposes.
 */

/**
 * The slice `resolveBaseBranch` reads: the declared base-branch input, the
 * branch the run started on and the repository's default branch.
 */
export interface BaseBranchContext {
  payload: ResolvedPayload;
  repo: RunContextData["repo"];
  toolState: Pick<ToolState, "initialHead">;
}

/**
 * Pure base-branch picker. Precedence: an explicit `base_branch` declaration
 * always wins; then the branch the run started on, so a run dispatched on
 * `develop` proposes into `develop`; then the repository's default branch
 * (GitHub reports it — normally `main`, sometimes `master`); otherwise prefer
 * `main`, then `master`; final fallback `main`. Split out from git/ctx so it's
 * exhaustively testable.
 */
export function pickBaseBranch(opts: {
  declared?: string | undefined;
  startBranch?: string | undefined;
  defaultBranch?: string | undefined;
  mainExists: boolean;
  masterExists: boolean;
}): string {
  if (opts.declared) return opts.declared;
  if (opts.startBranch) return opts.startBranch;
  if (opts.defaultBranch) return opts.defaultBranch;
  if (opts.mainExists) return "main";
  if (opts.masterExists) return "master";
  return "main";
}

/** true when `branch` exists as a remote-tracking or local ref. */
function branchExists(branch: string): boolean {
  for (const ref of [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`]) {
    try {
      $("git", ["rev-parse", "--verify", "--quiet", ref], { log: false });
      return true;
    } catch {
      // ref absent — try the next form
    }
  }
  return false;
}

/**
 * The branch the run started on, while HEAD is somewhere else. A run that is
 * still on its starting branch is proposing or summarising that branch itself,
 * so it cannot be the base; the run started detached (a pull request's merge
 * ref) has no branch to offer.
 */
function startBranchOf(ctx: BaseBranchContext): string | undefined {
  const head = ctx.toolState.initialHead;
  if (head?.kind !== "branch") return undefined;
  let current: string;
  try {
    current = $("git", ["rev-parse", "--abbrev-ref", "HEAD"], { log: false });
  } catch {
    return undefined;
  }
  return current === head.name ? undefined : head.name;
}

/**
 * Deterministically resolve the branch a PR targets, so the base is never left
 * to the agent's guess: the `base_branch` input, else the branch the run
 * started on, else the repository's default branch (`main`, or `master`). Git
 * is only probed for main/master in the last-resort case where none of those is
 * available (essentially never).
 */
export function resolveBaseBranch(ctx: BaseBranchContext): string {
  const declared = ctx.payload.baseBranch?.trim() || undefined;
  const startBranch = declared ? undefined : startBranchOf(ctx);
  const defaultBranch = ctx.repo.data.default_branch?.trim() || undefined;
  const needsProbe = !declared && !startBranch && !defaultBranch;
  return pickBaseBranch({
    declared,
    startBranch,
    defaultBranch,
    mainExists: needsProbe && branchExists("main"),
    masterExists: needsProbe && branchExists("master"),
  });
}
