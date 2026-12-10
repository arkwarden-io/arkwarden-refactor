import { describe, expect, it, vi } from "vitest";
import { AddLabelsTool } from "#app/mcp/labels";
import type { ToolContext } from "#app/mcp/server";

type ToolResultShape = { content: [{ type: "text"; text: string }]; isError?: boolean };

async function runTool(t: { execute?: unknown }, params: unknown): Promise<ToolResultShape> {
  const exec = t.execute as (p: unknown, c: unknown) => Promise<ToolResultShape>;
  return exec(params, {});
}

function makeCtx(allowedLabels?: string[]) {
  const addLabels = vi.fn(async (_p: unknown) => ({
    data: [{ name: "needs-human" }, { name: "proposed-unproven" }],
  }));
  const ctx = {
    octokit: { rest: { issues: { addLabels } } },
    repo: { owner: "octo", name: "repo" },
    toolState: {},
    payload: { allowedLabels },
  } as unknown as ToolContext;
  return { ctx, addLabels };
}

describe("AddLabelsTool", () => {
  it("adds labels and returns the resulting label set", async () => {
    const { ctx, addLabels } = makeCtx();
    const result = await runTool(AddLabelsTool(ctx), {
      issue_number: 12,
      labels: ["needs-human", "proposed-unproven"],
    });

    expect(result.isError).toBeUndefined();
    expect(addLabels).toHaveBeenCalledWith({
      owner: "octo",
      repo: "repo",
      issue_number: 12,
      labels: ["needs-human", "proposed-unproven"],
    });
    const text = result.content[0].text;
    expect(text).toContain("success: true");
    expect(text).toContain("needs-human");
    expect(text).toContain("proposed-unproven");
  });

  it.each([
    ["automerge"],
    ["bug"],
    ["arkwarden-self-heal-attempt-x"],
    ["needs-human", "automerge"],
  ])("refuses a label the engine does not set: %s", async (...labels) => {
    const { ctx, addLabels } = makeCtx();
    const result = await runTool(AddLabelsTool(ctx), { issue_number: 12, labels });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("refusing to add label");
    expect(addLabels).not.toHaveBeenCalled();
  });

  it("accepts the self-heal attempt label", async () => {
    const { ctx, addLabels } = makeCtx();
    const result = await runTool(AddLabelsTool(ctx), {
      issue_number: 12,
      labels: ["arkwarden-self-heal-attempt-2"],
    });
    expect(result.isError).toBeUndefined();
    expect(addLabels).toHaveBeenCalledOnce();
  });

  it("accepts a label the operator named in allowed_labels, and still refuses the rest", async () => {
    const { ctx, addLabels } = makeCtx(["ready-to-merge"]);
    const ok = await runTool(AddLabelsTool(ctx), {
      issue_number: 12,
      labels: ["needs-human", "ready-to-merge"],
    });
    expect(ok.isError).toBeUndefined();
    expect(addLabels).toHaveBeenCalledOnce();

    addLabels.mockClear();
    const refused = await runTool(AddLabelsTool(ctx), {
      issue_number: 12,
      labels: ["ready-to-merge", "automerge"],
    });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('"automerge"');
    expect(addLabels).not.toHaveBeenCalled();
  });

  it("matches an allowed label exactly, not by case or prefix", async () => {
    const { ctx, addLabels } = makeCtx(["ready-to-merge"]);
    for (const label of ["Ready-To-Merge", "ready-to-merge-now"]) {
      const result = await runTool(AddLabelsTool(ctx), { issue_number: 12, labels: [label] });
      expect(result.isError).toBe(true);
    }
    expect(addLabels).not.toHaveBeenCalled();
  });

  it("surfaces API failures as tool errors", async () => {
    const { ctx, addLabels } = makeCtx();
    addLabels.mockRejectedValueOnce(new Error("Label does not exist"));
    const result = await runTool(AddLabelsTool(ctx), { issue_number: 12, labels: ["needs-human"] });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Label does not exist");
  });
});
