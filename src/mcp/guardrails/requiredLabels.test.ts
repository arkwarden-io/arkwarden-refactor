import { describe, expect, it, vi } from "vitest";
import type { GitHubWriteToolContext } from "#app/mcp/capabilityContext";
import { enforceRequiredPrLabels, requiredPrLabels } from "#app/mcp/guardrails/requiredLabels";

type Session = Record<string, unknown>;

function ctx(session: Session, mode: string | undefined = "Remediate") {
  const addLabels = vi.fn(async (_: unknown) => ({}));
  const update = vi.fn(async (_: unknown) => ({}));
  const value = {
    payload: {},
    toolState: { selectedMode: mode, scanSession: session },
    repo: { owner: "o", name: "r" },
    octokit: { rest: { issues: { addLabels }, pulls: { update } } },
  } as unknown as GitHubWriteToolContext;
  return { ctx: value, addLabels, update };
}

describe("requiredPrLabels", () => {
  it("requires nothing for a run with no escalation", () => {
    expect(requiredPrLabels(ctx({}).ctx)).toEqual([]);
    expect(requiredPrLabels(ctx({ escalation: { plan: [], regressions: 0 } }).ctx)).toEqual([]);
  });

  it("requires needs-human when the plan crossed an escalation line", () => {
    const { ctx: c } = ctx({ escalation: { plan: ["high blast radius"] } });
    expect(requiredPrLabels(c)).toEqual(["needs-human"]);
  });

  it("requires needs-human when the fix introduced a regression", () => {
    expect(requiredPrLabels(ctx({ escalation: { regressions: 2 } }).ctx)).toEqual(["needs-human"]);
  });

  it("requires proposed-unproven for an unproven adoption, unless an equivalence proof exists", () => {
    expect(requiredPrLabels(ctx({ refactorProposedUnproven: true }, "Refactor").ctx)).toEqual([
      "proposed-unproven",
    ]);
    expect(
      requiredPrLabels(
        ctx(
          { refactorProposedUnproven: true, refactorEquivalence: { equivalent: true } },
          "Refactor",
        ).ctx,
      ),
    ).toEqual([]);
  });

  it("asks for both when both hold, and for nothing outside a guarded mode", () => {
    const both = { escalation: { regressions: 1 }, refactorProposedUnproven: true };
    expect(requiredPrLabels(ctx(both, "Refactor").ctx)).toEqual([
      "needs-human",
      "proposed-unproven",
    ]);
    expect(requiredPrLabels(ctx(both, "TerraformCodeReview").ctx)).toEqual([]);
  });
});

describe("enforceRequiredPrLabels", () => {
  it("adds the required labels to the PR just opened", async () => {
    const { ctx: c, addLabels, update } = ctx({ escalation: { regressions: 1 } });
    await expect(enforceRequiredPrLabels(c, 7)).resolves.toEqual(["needs-human"]);
    expect(addLabels).toHaveBeenCalledWith({
      owner: "o",
      repo: "r",
      issue_number: 7,
      labels: ["needs-human"],
    });
    expect(update).not.toHaveBeenCalled();
  });

  it("makes no call when nothing is required", async () => {
    const { ctx: c, addLabels } = ctx({});
    await expect(enforceRequiredPrLabels(c, 7)).resolves.toEqual([]);
    expect(addLabels).not.toHaveBeenCalled();
  });

  it("closes the PR again and fails when the labels cannot be applied", async () => {
    const { ctx: c, addLabels, update } = ctx({ escalation: { plan: ["stateful replace"] } });
    addLabels.mockRejectedValueOnce(new Error("Resource not accessible by integration"));
    await expect(enforceRequiredPrLabels(c, 7)).rejects.toThrow(
      /#7 was closed again.*needs-human.*Resource not accessible/s,
    );
    expect(update).toHaveBeenCalledWith({ owner: "o", repo: "r", pull_number: 7, state: "closed" });
  });
});
