import { computeIncrementalDiff as computeSharedIncrementalDiff } from "@arkwarden/ci/rangeDiff";
import { $async } from "@arkwarden/sandbox/shell";
import {
  ENGINE_GIT_ENV,
  GIT_PROGRAM_CONFIG,
  gitExecAsync,
  isolatedGitEnv,
  repositoryDriverConfig,
} from "#app/utils/gitExec";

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
  // The shared range-diff runs git through `sh -c`, so it cannot go through `gitExec`; it gets
  // the same program pins, driver neutralisation and transport limits through its environment.
  // Its own `GIT_CONFIG_*` safe.directory entry is replaced by `isolatedGitEnv`'s.
  const exec: typeof $async = (cmd, args, options) => {
    const passthrough = Object.fromEntries(
      Object.entries(typeof options?.env === "object" ? options.env : {}).filter(
        ([name]) => !/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(name),
      ),
    );
    return $async(cmd, args, {
      ...options,
      ...(cwd === undefined ? {} : { cwd }),
      env: isolatedGitEnv({
        env: { ...ENGINE_GIT_ENV, ...passthrough },
        config: { ...GIT_PROGRAM_CONFIG, ...repositoryDriverConfig(cwd) },
      }),
    });
  };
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
