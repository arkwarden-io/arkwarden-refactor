import { errorMessage } from "@arkwarden/core/errors";
import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";
import type { RunContextData } from "#app/utils/cloud/runContextData";
import type { ResolvedPayload } from "#app/utils/config/payload";
import { gitExec } from "#app/utils/gitExec";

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
      gitExec(["rev-parse", "--verify", "--quiet", ref], { log: false });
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
    current = gitExec(["rev-parse", "--abbrev-ref", "HEAD"], { log: false });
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

/** What {@link assertRunStartsFromBase} reads. */
export interface RunStartContext {
  payload: Pick<ResolvedPayload, "baseBranch" | "importHandoff">;
  repo: Pick<RunContextData["repo"], "owner" | "name">;
  toolState: Pick<ToolState, "initialHead" | "initialSha">;
  octokit: {
    rest: {
      repos: {
        compareCommits: (params: {
          owner: string;
          repo: string;
          base: string;
          head: string;
          per_page?: number;
        }) => Promise<{ data: { ahead_by: number } }>;
      };
    };
  };
}

/**
 * Refuse a run that would propose somebody else's commits. A fix is committed on top of the checked-out
 * commit, and `base_branch` only says where the pull request goes: a scheduled run starts on the default
 * branch, so with `base_branch: develop` and no `ref:` on the checkout, the pull request into `develop`
 * also carries every commit `develop` does not have yet. Asked at the start of the run, before a model is
 * called. A comparison that cannot be made (no such branch, an API outage) decides nothing here.
 */
export async function assertRunStartsFromBase(ctx: RunStartContext): Promise<void> {
  const base = ctx.payload.baseBranch?.trim();
  const head = ctx.toolState.initialSha;
  // an Import hand-off pins its own base and checks the start commit itself (see pr.ts)
  if (!base || !head || ctx.payload.importHandoff) return;
  const start = ctx.toolState.initialHead;
  if (start?.kind === "branch" && start.name === base) return;
  let ahead: number;
  try {
    const { data } = await ctx.octokit.rest.repos.compareCommits({
      owner: ctx.repo.owner,
      repo: ctx.repo.name,
      base,
      head,
      per_page: 1,
    });
    ahead = data.ahead_by;
  } catch (err) {
    log.debug(`» compare ${base}...${head.slice(0, 7)} failed: ${errorMessage(err)}`);
    return;
  }
  if (ahead === 0) return;
  const from = start?.kind === "branch" ? `'${start.name}'` : `commit ${head.slice(0, 7)}`;
  throw new Error(
    `base_branch is '${base}', but this run started from ${from}, which has ${ahead} commit${ahead === 1 ? "" : "s"} that '${base}' does not have. ` +
      `The pull request would include ${ahead === 1 ? "it" : "them"}. Check out the base branch first: set \`ref: ${base}\` on the actions/checkout step.`,
  );
}
