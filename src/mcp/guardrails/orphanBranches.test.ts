// A run that stops after push_branch and before create_pull_request must not leave its branch behind.
import { describe, expect, it, vi } from "vitest";
import { deleteOrphanedBranches } from "#app/mcp/guardrails/orphanBranches";
import { prRefusalSummary } from "#app/mcp/guardrails/prRefusal";
import type { ToolContext } from "#app/mcp/server";

function setup(opts: {
  mode?: string;
  pushed?: Record<string, string>;
  withPr?: string[];
  openPrOnBranch?: string[];
  remoteSha?: Record<string, string>;
  deleteFails?: boolean;
}) {
  const pulls = {
    list: vi.fn(async (p: { head: string }) => ({
      data: (opts.openPrOnBranch ?? []).some((b) => p.head === `octo:${b}`) ? [{ number: 9 }] : [],
    })),
  };
  const git = {
    getRef: vi.fn(async (p: { ref: string }) => ({
      data: { object: { sha: opts.remoteSha?.[p.ref.replace("heads/", "")] ?? "sha-pushed" } },
    })),
    deleteRef: vi.fn(async () => {
      if (opts.deleteFails) throw new Error("403");
    }),
  };
  const pushedHeads = new Map(
    Object.entries(opts.pushed ?? {}).map(([k, v]) => [k.includes(" ") ? k : `origin ${k}`, v]),
  );
  const toolState = {
    selectedMode: opts.mode ?? "Remediate",
    pushedHeads,
    createdPullRequestHeads: new Map(
      (opts.withPr ?? []).map((headRef, i) => [i + 1, { headRef, headSha: "x" }]),
    ),
  };
  const ctx = {
    toolState,
    payload: {},
    repo: { owner: "octo", name: "repo", data: { default_branch: "main" } },
    octokit: { rest: { pulls, git } },
  } as unknown as Parameters<typeof deleteOrphanedBranches>[0];
  return { ctx, git, pulls, toolState: toolState as unknown as ToolContext["toolState"] };
}

describe("deleteOrphanedBranches", () => {
  it("deletes a branch this run pushed when the run stopped before its PR, and says so in the summary", async () => {
    const { ctx, git, toolState } = setup({ pushed: { "remediate/g1": "sha-pushed" } });
    await expect(deleteOrphanedBranches(ctx)).resolves.toEqual(["remediate/g1"]);
    expect(git.deleteRef).toHaveBeenCalledWith({
      owner: "octo",
      repo: "repo",
      ref: "heads/remediate/g1",
    });
    expect(prRefusalSummary(toolState)).toMatch(/remediate\/g1/);
  });

  it("keeps a branch a PR of this run carries", async () => {
    const { ctx, git } = setup({
      pushed: { "remediate/g1": "sha-pushed" },
      withPr: ["remediate/g1"],
    });
    await expect(deleteOrphanedBranches(ctx)).resolves.toEqual([]);
    expect(git.deleteRef).not.toHaveBeenCalled();
  });

  it("keeps a branch an earlier run's open PR carries (this run only updated it)", async () => {
    const { ctx, git } = setup({
      pushed: { "remediate/g1": "sha-pushed" },
      openPrOnBranch: ["remediate/g1"],
    });
    await expect(deleteOrphanedBranches(ctx)).resolves.toEqual([]);
    expect(git.deleteRef).not.toHaveBeenCalled();
  });

  it("keeps a branch someone pushed to after this run did", async () => {
    const { ctx, git } = setup({
      pushed: { "remediate/g1": "sha-pushed" },
      remoteSha: { "remediate/g1": "sha-someone-else" },
    });
    await expect(deleteOrphanedBranches(ctx)).resolves.toEqual([]);
    expect(git.deleteRef).not.toHaveBeenCalled();
  });

  it("never touches a branch of a person's naming, the default branch, or a fork's push", async () => {
    const { ctx, git } = setup({
      pushed: {
        "release/1.x": "s",
        main: "s",
        "https://github.com/fork/repo remediate/g2": "s",
      },
    });
    await expect(deleteOrphanedBranches(ctx)).resolves.toEqual([]);
    expect(git.deleteRef).not.toHaveBeenCalled();
  });

  it("does nothing outside a guarded mode", async () => {
    const { ctx, git } = setup({ mode: "Build", pushed: { "remediate/g1": "sha-pushed" } });
    await expect(deleteOrphanedBranches(ctx)).resolves.toEqual([]);
    expect(git.deleteRef).not.toHaveBeenCalled();
  });

  it("handles each branch on its own and never throws when a delete fails", async () => {
    const { ctx } = setup({
      pushed: { "remediate/g1": "sha-pushed", "arkwarden/refactor-x": "sha-pushed" },
      deleteFails: true,
    });
    await expect(deleteOrphanedBranches(ctx)).resolves.toEqual([]);
  });

  it("covers the other branch-per-change modes", async () => {
    const { ctx, git } = setup({
      mode: "UpdateDependencies",
      pushed: { "arkwarden/update-deps-aws-6": "sha-pushed" },
    });
    await expect(deleteOrphanedBranches(ctx)).resolves.toEqual(["arkwarden/update-deps-aws-6"]);
    expect(git.deleteRef).toHaveBeenCalledTimes(1);
  });
});
