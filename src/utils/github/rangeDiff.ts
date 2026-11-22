import { computeIncrementalDiff as computeSharedIncrementalDiff } from "@infraweaver-io/ci/rangeDiff";
import { $async } from "@infraweaver-io/sandbox/shell";
import { gitExecAsync } from "#app/utils/gitExec";

type ComputeIncrementalDiffParams = {
  baseBranch: string;
  beforeSha: string;
  headSha: string;
  /** the repo to run in; the process cwd when unset */
  cwd?: string;
};

/**
 * Computes the incremental diff between two versions of a PR using range-diff
 * on virtual squash commits created via `git commit-tree`, falling back to the
 * plain diff between the two heads for a push that only added commits.
 */
export async function computeIncrementalDiff(
  params: ComputeIncrementalDiffParams,
): Promise<string | null> {
  const { cwd, ...rest } = params;
  const exec: typeof $async = (cmd, args, options) =>
    $async(cmd, args, cwd === undefined ? options : { ...options, cwd });
  return (await computeSharedIncrementalDiff({ ...rest, exec })) ?? fastForwardDiff(params);
}

/**
 * range-diff pairs the two squashed versions only when their patches look
 * alike, and a small Terraform patch with one line changed often does not — it
 * then reports the versions as unrelated and yields nothing. A push that only
 * added commits needs no pairing: its incremental change is the plain diff
 * between the two heads, unless a merge brought base-branch changes along.
 */
async function fastForwardDiff(params: ComputeIncrementalDiffParams): Promise<string | null> {
  const { beforeSha, headSha, cwd } = params;
  const options = { log: false, ...(cwd === undefined ? {} : { cwd }) };
  try {
    await gitExecAsync(["merge-base", "--is-ancestor", beforeSha, headSha], options);
    const merges = await gitExecAsync(
      ["rev-list", "--merges", `${beforeSha}..${headSha}`],
      options,
    );
    if (merges.trim()) return null;
    const diff = await gitExecAsync(["diff", "--no-color", beforeSha, headSha], options);
    return diff.trim() ? diff : null;
  } catch {
    // not an ancestor (a force-push that rewrote history), or git failed
    return null;
  }
}
