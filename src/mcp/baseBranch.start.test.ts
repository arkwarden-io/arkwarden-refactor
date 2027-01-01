import { describe, expect, it, vi } from "vitest";
import { assertRunStartsFromBase, type RunStartContext } from "#app/mcp/baseBranch";

const SHA = "a".repeat(40);

function context(over: {
  baseBranch?: string;
  start?: string;
  ahead?: number | Error;
  handoff?: boolean;
}) {
  const compareCommits = vi.fn(async () => {
    if (over.ahead instanceof Error) throw over.ahead;
    return { data: { ahead_by: over.ahead ?? 0 } };
  });
  const ctx = {
    payload: {
      baseBranch: over.baseBranch,
      importHandoff: over.handoff ? { branch: "arkwarden-import/import", pr: 7 } : undefined,
    },
    repo: { owner: "acme", name: "infra" },
    toolState: {
      initialHead: over.start
        ? { kind: "branch", name: over.start }
        : { kind: "detached", sha: SHA },
      initialSha: SHA,
    },
    octokit: { rest: { repos: { compareCommits } } },
  } as unknown as RunStartContext;
  return { ctx, compareCommits };
}

describe("a run that proposes into base_branch", () => {
  it("is refused when it starts from commits the base does not have", async () => {
    const { ctx, compareCommits } = context({ baseBranch: "develop", start: "main", ahead: 3 });
    await expect(assertRunStartsFromBase(ctx)).rejects.toThrow(
      /started from 'main', which has 3 commits that 'develop' does not have.*`ref: develop`/,
    );
    expect(compareCommits).toHaveBeenCalledWith(
      expect.objectContaining({ base: "develop", head: SHA }),
    );
  });

  it("names the commit when the checkout has no branch", async () => {
    const { ctx } = context({ baseBranch: "develop", ahead: 1 });
    await expect(assertRunStartsFromBase(ctx)).rejects.toThrow(
      /commit aaaaaaa, which has 1 commit that/,
    );
  });

  it("starts when the base already has every commit", async () => {
    const { ctx } = context({ baseBranch: "release/1", start: "main", ahead: 0 });
    await expect(assertRunStartsFromBase(ctx)).resolves.toBeUndefined();
  });

  it.each([
    ["no base_branch is set", { start: "main" }],
    ["the run is on the base branch", { baseBranch: "develop", start: "develop" }],
    ["it is an Import hand-off", { baseBranch: "develop", start: "main", handoff: true }],
  ])("asks nothing when %s", async (_name, over) => {
    const { ctx, compareCommits } = context({ ...over, ahead: 5 });
    await expect(assertRunStartsFromBase(ctx)).resolves.toBeUndefined();
    expect(compareCommits).not.toHaveBeenCalled();
  });

  it("does not stop a run over a comparison that cannot be made", async () => {
    const { ctx } = context({
      baseBranch: "develop",
      start: "main",
      ahead: new Error("Not Found"),
    });
    await expect(assertRunStartsFromBase(ctx)).resolves.toBeUndefined();
  });
});
