// What the open-PR caps and the overlap check count as "the engine's PR", and how a refusal is
// shown to the person who owns the repository, not only to the agent.
import { describe, expect, it, vi } from "vitest";
import { assertNotAlreadyProposed, assertUnderOpenPrCaps } from "#app/mcp/guardrails";
import { isEnginePr } from "#app/mcp/guardrails/prCaps";
import { prRefusalSummary } from "#app/mcp/guardrails/prRefusal";
import type { ToolContext } from "#app/mcp/server";
import { ARKWARDEN_DIVIDER } from "#app/utils/github/buildArkwardenFooter";

const BASE = { repo: { id: 1 } };
const REFACTOR_MODE = "Refactor";

type FakePr = { number?: number; ref: string; body?: string; files?: string[]; fork?: boolean };

function makeCtx(prs: FakePr[], payload: Record<string, unknown> = {}) {
  const list = vi.fn();
  const listFiles = vi.fn();
  const paginate = vi.fn(async (endpoint: unknown, params: Record<string, unknown>) => {
    if (endpoint === list) {
      return prs.map((p, i) => ({
        number: p.number ?? i + 1,
        body: p.body ?? null,
        head: { ref: p.ref, repo: { id: p.fork ? 2 : 1 } },
        base: BASE,
      }));
    }
    const pr = prs.find((p, i) => (p.number ?? i + 1) === params.pull_number);
    return (pr?.files ?? []).map((filename) => ({ filename }));
  });
  const toolState: Record<string, unknown> = { selectedMode: REFACTOR_MODE };
  const ctx = {
    toolState,
    payload,
    repo: { owner: "octo", name: "repo" },
    octokit: {
      paginate,
      rest: {
        pulls: {
          list: list.mockResolvedValue({ data: [] }),
          listFiles,
        },
      },
    },
  } as unknown as ToolContext;
  return { ctx, toolState: toolState as unknown as ToolContext["toolState"] };
}

describe("isEnginePr: only a PR the engine opened counts", () => {
  it.each([
    ["remediate/s3-encryption", null],
    ["remediate-refactor/g1", null],
    ["arkwarden/refactor-logging", null],
    ["arkwarden/update-deps-aws-6", null],
    ["arkwarden/modernize-launch-config", null],
    ["arkwarden/cost-idle-nat", null],
    ["arkwarden/generate-vpc", null],
    // an improvised name still carries the engine's footer
    ["arkwarden/remediate-abc", `body\n${ARKWARDEN_DIVIDER}\nvia ArkWarden`],
  ])("%s is the engine's", (ref, body) => {
    expect(isEnginePr({ head: { ref }, body })).toBe(true);
  });

  it.each([
    ["arkwarden/my-notes", "Please review my notes"],
    ["arkwarden/rename-vpc", null],
    ["arkwarden/", null],
    ["feature/dev-bucket", null],
    ["dependabot/npm/x", null],
    ["main", null],
    ["Remediate/x", null],
  ])("%s is not", (ref, body) => {
    expect(isEnginePr({ head: { ref }, body })).toBe(false);
  });
});

describe("open-PR caps count the engine's PRs, not a person's arkwarden/ branch", () => {
  it("a person's arkwarden/* PRs do not fill the concurrency cap", async () => {
    const { ctx } = makeCtx(
      [{ ref: "arkwarden/my-notes" }, { ref: "arkwarden/rename-vpc" }, { ref: "remediate/a" }],
      { prConcurrentLimit: 2 },
    );
    await expect(assertUnderOpenPrCaps(ctx)).resolves.toBeUndefined();
  });

  it("the engine's own do", async () => {
    const { ctx } = makeCtx([{ ref: "arkwarden/refactor-a" }, { ref: "remediate/a" }], {
      prConcurrentLimit: 2,
    });
    await expect(assertUnderOpenPrCaps(ctx)).rejects.toThrow(/cap reached/);
  });

  it("a person's PR on an arkwarden/ branch does not block the same file", async () => {
    const { ctx } = makeCtx([{ ref: "arkwarden/my-notes", files: ["env/dev/main.tf"] }]);
    await expect(
      assertNotAlreadyProposed(ctx as never, {
        branch: "arkwarden/refactor-dev",
        base: "main",
        changed: ["env/dev/main.tf"],
      }),
    ).resolves.toBeUndefined();
  });
});

describe("a refusal is shown to the owner with the count and the fix", () => {
  const NEW = { branch: "arkwarden/refactor-new", base: "main", changed: ["env/dev/main.tf"] };

  it("past 30 open engine PRs: names the count, how many to clear, and lands in the job summary", async () => {
    const prs = Array.from({ length: 34 }, (_, i) => ({
      number: i + 1,
      ref: `arkwarden/refactor-old-${i}`,
      files: ["elsewhere.tf"],
    }));
    const { ctx, toolState } = makeCtx(prs);
    await expect(assertNotAlreadyProposed(ctx as never, NEW)).rejects.toThrow(/too many open PRs/);
    const summary = prRefusalSummary(toolState);
    expect(summary).toMatch(/No pull request was opened/);
    expect(summary).toMatch(/34 open ArkWarden pull requests/);
    expect(summary).toMatch(/Merge or close at least 4 of them/);
  });

  it("an overlap names the PR to merge or close", async () => {
    const { ctx, toolState } = makeCtx([
      { number: 77, ref: "arkwarden/refactor-dev", files: ["env/dev/main.tf"] },
    ]);
    await expect(assertNotAlreadyProposed(ctx as never, NEW)).rejects.toThrow(/#77/);
    expect(prRefusalSummary(toolState)).toMatch(/Merge or close #77/);
  });

  it("a second Remediate concern in a file waits, and the owner is told which PR to merge", async () => {
    const { ctx, toolState } = makeCtx([
      { number: 12, ref: "remediate/s3-encryption", files: ["env/dev/main.tf"] },
    ]);
    toolState.selectedMode = "Remediate";
    await expect(
      assertNotAlreadyProposed(ctx as never, { ...NEW, branch: "remediate/s3-versioning" }),
    ).rejects.toThrow(/#12/);
    const summary = prRefusalSummary(toolState);
    expect(summary).toMatch(/No pull request was opened/);
    expect(summary).toMatch(/Merge or close #12/);
  });

  it("the open-PR cap names the setting that raises it", async () => {
    const { ctx, toolState } = makeCtx([{ ref: "remediate/a" }, { ref: "remediate/b" }], {
      prConcurrentLimit: 2,
    });
    await expect(assertUnderOpenPrCaps(ctx)).rejects.toThrow();
    const summary = prRefusalSummary(toolState);
    expect(summary).toMatch(/2 ArkWarden pull requests are already open/);
    expect(summary).toMatch(/pr_concurrent_limit/);
  });

  it("a run with no refusal adds nothing to the summary", () => {
    const { toolState } = makeCtx([]);
    expect(prRefusalSummary(toolState)).toBeUndefined();
  });
});
