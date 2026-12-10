import { describe, expect, it, vi } from "vitest";
import type { GitHubWriteToolContext } from "#app/mcp/capabilityContext";
import { draftUnplannedPullRequests } from "#app/mcp/guardrails/requiredLabels";

vi.mock("#app/utils/cli", () => ({ log: { info: vi.fn(), warning: vi.fn(), debug: vi.fn() } }));

const PLANNED = "a".repeat(40);
const OTHER = "b".repeat(40);

type Pull = { draft: boolean; state: string; node_id: string; head: { sha: string } };
const pull = (sha: string, over: Partial<Pull> = {}): Pull => ({
  draft: false,
  state: "open",
  node_id: "PR_node",
  head: { sha },
  ...over,
});

function setup(opts: {
  pulls: Record<number, Pull>;
  /** head recorded when the run opened each pull request */
  opened: Record<number, string | undefined>;
  planCommit?: string | undefined;
  mode?: string;
}) {
  const get = vi.fn(async ({ pull_number }: { pull_number: number }) => {
    const data = opts.pulls[pull_number];
    if (!data) throw new Error("404");
    return { data: { ...data, node_id: `PR_${pull_number}` } };
  });
  const graphql = vi.fn(async (_query: string, _vars: unknown) => ({}));
  const numbers = Object.keys(opts.opened).map(Number);
  const ctx = {
    payload: {},
    toolState: {
      selectedMode: opts.mode ?? "Remediate",
      scanSession: opts.planCommit === undefined ? {} : { lastPlanCommit: opts.planCommit },
      createdPullRequests: new Set(numbers),
      createdPullRequestHeads: new Map(
        numbers.map((n) => [n, { headRef: `r/${n}`, headSha: opts.opened[n], nodeId: `PR_${n}` }]),
      ),
    },
    repo: { owner: "o", name: "r" },
    octokit: { rest: { pulls: { get } }, graphql },
  } as unknown as GitHubWriteToolContext;
  const converted = () => graphql.mock.calls.map((c) => (c[1] as { id: string }).id);
  return { ctx, get, graphql, converted };
}

describe("draftUnplannedPullRequests (each pull request is judged on its own head)", () => {
  it("keeps ready only the one whose head is the recorded one AND the planned commit", async () => {
    const { ctx, converted, graphql } = setup({
      pulls: { 4: pull(PLANNED), 5: pull(OTHER) },
      opened: { 4: PLANNED, 5: PLANNED },
      planCommit: PLANNED,
    });
    await draftUnplannedPullRequests(ctx);
    // #5 was pushed to after it opened: its head is not the commit the plan covered
    expect(converted()).toEqual(["PR_5"]);
    expect(graphql.mock.calls[0]?.[0]).toContain("convertPullRequestToDraft");
  });

  it("converts one whose head is the recorded one but not the planned commit", async () => {
    const { ctx, converted } = setup({
      pulls: { 4: pull(OTHER) },
      opened: { 4: OTHER },
      planCommit: PLANNED,
    });
    await draftUnplannedPullRequests(ctx);
    expect(converted()).toEqual(["PR_4"]);
  });

  it("converts one pushed to since it opened even if the plan covers its current head", async () => {
    const { ctx, converted } = setup({
      pulls: { 4: pull(PLANNED) },
      opened: { 4: OTHER },
      planCommit: PLANNED,
    });
    await draftUnplannedPullRequests(ctx);
    expect(converted()).toEqual(["PR_4"]);
  });

  it("fails closed: no plan commit, no recorded head, or no head reported converts", async () => {
    for (const s of [
      setup({ pulls: { 4: pull(PLANNED) }, opened: { 4: PLANNED }, planCommit: undefined }),
      setup({ pulls: { 4: pull(PLANNED) }, opened: { 4: undefined }, planCommit: PLANNED }),
      setup({
        pulls: { 4: { ...pull(PLANNED), head: {} as { sha: string } } },
        opened: { 4: PLANNED },
        planCommit: PLANNED,
      }),
    ]) {
      await draftUnplannedPullRequests(s.ctx);
      expect(s.converted()).toEqual(["PR_4"]);
    }
  });

  it("converts on the recorded node id when the head cannot be read", async () => {
    const { ctx, converted } = setup({ pulls: {}, opened: { 4: PLANNED }, planCommit: PLANNED });
    await draftUnplannedPullRequests(ctx);
    expect(converted()).toEqual(["PR_4"]);
  });

  it("leaves a draft, and a pull request that is no longer open, alone", async () => {
    const { ctx, graphql } = setup({
      pulls: { 4: pull(OTHER, { draft: true }), 5: pull(OTHER, { state: "closed" }) },
      opened: { 4: OTHER, 5: OTHER },
      planCommit: PLANNED,
    });
    await draftUnplannedPullRequests(ctx);
    expect(graphql).not.toHaveBeenCalled();
  });

  it("does nothing for a run that opened none, or in a mode the guardrails do not bind", async () => {
    const none = setup({ pulls: {}, opened: {} });
    await draftUnplannedPullRequests(none.ctx);
    expect(none.get).not.toHaveBeenCalled();

    const unguarded = setup({
      pulls: { 4: pull(OTHER) },
      opened: { 4: OTHER },
      mode: "TerraformCodeReview",
    });
    await draftUnplannedPullRequests(unguarded.ctx);
    expect(unguarded.get).not.toHaveBeenCalled();
  });

  it("converts the rest when one cannot be, then fails naming it", async () => {
    const { ctx, converted, graphql } = setup({
      pulls: { 5: pull(OTHER) },
      opened: { 3: undefined, 5: OTHER },
      planCommit: PLANNED,
    });
    // #3 cannot be read and has no node id to fall back on
    (ctx.toolState.createdPullRequestHeads as Map<number, object>).set(3, {
      headRef: "r/3",
      headSha: undefined,
    });
    await expect(draftUnplannedPullRequests(ctx)).rejects.toThrow(/#3: 404/);
    expect(converted()).toEqual(["PR_5"]);
    expect(graphql).toHaveBeenCalledTimes(1);
  });
});
