// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The commit a gate is about to judge, read from the tree itself. A verdict labelled with a commit
 * it did not see would let a review approve that commit, so the event's head is only claimed for a
 * checkout of it. Read BEFORE the gates run: their own `terraform init` may write to the tree.
 */
import { run } from "#app/scan/index";
import { runnerEnv } from "#app/utils/processEnv";

/** what a gate judges: Terraform, its variable files and the Rego beside it */
const JUDGED_SOURCE = /\.(?:tf|tofu|tfvars|rego)(?:\.json)?$/;
/** modules an earlier `terraform init` downloaded are not the commit's sources */
const DOWNLOADED = /(?:^|\/)\.(?:terraform|terragrunt-cache)\//;

/**
 * `eventHead` when the checkout is that commit, or the merge of it into the base that GitHub made
 * for this run (the default `pull_request` checkout, whose second parent it is); otherwise the
 * checked-out commit. Undefined when that cannot be read, or a Terraform or Rego file differs
 * from it.
 */
export function judgedCommit(cwd: string, eventHead: string | undefined): string | undefined {
  const git = (...args: string[]) => {
    const result = run("git", args, cwd);
    return result.status === 0 ? result.stdout : undefined;
  };
  const head = git("rev-parse", "HEAD")?.trim();
  const changed = git("diff", "--name-only", "-z", "HEAD");
  // ignored files too: Terraform reads them
  const added = git("ls-files", "--others", "-z");
  if (!head || changed === undefined || added === undefined) return undefined;
  const paths = `${changed}\0${added}`.split("\0");
  if (paths.some((path) => JUDGED_SOURCE.test(path) && !DOWNLOADED.test(path))) return undefined;
  if (!eventHead || head === eventHead) return head;
  // only the merge GitHub made for this run: anyone can push a merge commit with these parents
  if (head !== runnerEnv.GITHUB_SHA) return head;
  // the commit object names its parents even in a shallow clone, where they are absent
  const [header = ""] = git("cat-file", "-p", "HEAD")?.split("\n\n") ?? [];
  const parents = header.split("\n").flatMap((line) => /^parent (\w+)/.exec(line)?.[1] ?? []);
  return parents.length === 2 && parents[1] === eventHead ? eventHead : head;
}
