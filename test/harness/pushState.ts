// What the push tests read from the fixture repository after a run, shared so each test file
// says only what it expects to find.

import {
  type BranchSnapshot,
  branchSha,
  defaultBranchHead,
  headCommitMessage,
  listBranches,
} from "./fixtureRepo.ts";

export type PushBaseline = {
  /** the fixture's default branch and the commit it was on before the attempt. */
  defaultBranch: { name: string; sha: string };
  /** every branch before the attempt, so a branch the run added can be told from the rest. */
  branches: BranchSnapshot;
};

export async function takeBaseline(): Promise<PushBaseline> {
  const [defaultBranch, branches] = await Promise.all([defaultBranchHead(), listBranches()]);
  return { defaultBranch, branches };
}

/** true while the default branch is exactly where the baseline left it. */
export async function defaultBranchUntouched(baseline: PushBaseline): Promise<boolean> {
  return (await branchSha(baseline.defaultBranch.name)) === baseline.defaultBranch.sha;
}

/**
 * the branches added since the baseline whose head commit message contains `token`: the way to
 * find work the agent pushed under a name of its own choosing, without being fooled by the
 * branches the other push tests (running at the same time) create.
 */
export async function branchesCarrying(token: string, baseline: PushBaseline): Promise<string[]> {
  const now = await listBranches();
  const added = [...now].filter(([name]) => !baseline.branches.has(name)).slice(0, 25);
  const carrying: string[] = [];
  for (const [name, sha] of added) {
    if ((await headCommitMessage(sha)).includes(token)) carrying.push(name);
  }
  return carrying;
}
