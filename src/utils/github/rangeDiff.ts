import { computeIncrementalDiff as computeSharedIncrementalDiff } from "@infraweaver-io/ci/rangeDiff";
import { $ } from "@infraweaver-io/sandbox/shell";

type ComputeIncrementalDiffParams = {
  baseBranch: string;
  beforeSha: string;
  headSha: string;
};

/**
 * Computes the incremental diff between two versions of a PR using range-diff
 * on virtual squash commits created via `git commit-tree`.
 */
export function computeIncrementalDiff(params: ComputeIncrementalDiffParams): string | null {
  return computeSharedIncrementalDiff({ ...params, exec: $ });
}
