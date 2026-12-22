import { describe, expect, it, vi } from "vitest";
import type { GitHubWriteToolContext } from "#app/mcp/capabilityContext";
import {
  enforceRequiredPrLabels,
  reapplyRequiredPrLabels,
  requiredPrLabels,
} from "#app/mcp/guardrails/requiredLabels";

type Session = Record<string, unknown>;

function ctx(session: Session, mode: string | undefined = "Remediate") {
  const addLabels = vi.fn(async (_: unknown) => ({ data: [] }));
  const update = vi.fn(async (_: unknown) => ({
    data: { number: 1, html_url: "https://example.test/pull/1" },
  }));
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

  it("requires needs-human when the verify had no baseline to compare against", () => {
    expect(requiredPrLabels(ctx({ escalation: { regressionsUnknown: true } }).ctx)).toEqual([
      "needs-human",
    ]);
    expect(requiredPrLabels(ctx({ escalation: { regressionsUnknown: false } }).ctx)).toEqual([]);
  });

  it("requires needs-human when a push took a lifecycle guard away", () => {
    const lost = {
      escalation: { guards: ["a lifecycle guard was removed (.: aws_db_instance.main)"] },
    };
    expect(requiredPrLabels(ctx(lost).ctx)).toEqual(["needs-human"]);
    expect(requiredPrLabels(ctx({ escalation: { guards: [] } }).ctx)).toEqual([]);
  });

  it("requires needs-human when the plan covered only some of the roots", () => {
    const partial = { lastPlanRoots: { planned: ["a"], all: ["a", "b"] } };
    expect(requiredPrLabels(ctx(partial).ctx)).toEqual(["needs-human"]);
    const whole = { lastPlanRoots: { planned: ["a", "b"], all: ["a", "b"] } };
    expect(requiredPrLabels(ctx(whole).ctx)).toEqual([]);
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

  it("says the PR is still open and unlabelled when the close fails too", async () => {
    const { ctx: c, addLabels, update } = ctx({ escalation: { plan: ["stateful replace"] } });
    addLabels.mockRejectedValueOnce(new Error("secondary rate limit"));
    update.mockRejectedValueOnce(new Error("HttpError: 502"));
    const failure = enforceRequiredPrLabels(c, 7);
    await expect(failure).rejects.toThrow(/#7 is still open and unlabelled/);
    await expect(failure).rejects.toThrow(/secondary rate limit.*502/s);
    await expect(failure).rejects.not.toThrow(/was closed again/);
  });
});

describe("reapplyRequiredPrLabels", () => {
  it("labels every PR the run opened with what the evidence requires by now", async () => {
    const { ctx: c, addLabels } = ctx({ escalation: { regressions: 1 } });
    (c.toolState as { createdPullRequests?: Set<number> }).createdPullRequests = new Set([3, 4]);
    await reapplyRequiredPrLabels(c);
    expect(
      addLabels.mock.calls.map((x) => (x[0] as { issue_number: number }).issue_number),
    ).toEqual([3, 4]);
  });

  it("labels the rest when one PR cannot be labelled, then fails naming it", async () => {
    const { ctx: c, addLabels, update } = ctx({ escalation: { regressions: 1 } });
    addLabels.mockImplementationOnce(async () => {
      throw new Error("forbidden");
    });
    (c.toolState as { createdPullRequests?: Set<number> }).createdPullRequests = new Set([3, 4]);
    await expect(reapplyRequiredPrLabels(c)).rejects.toThrow(/#3 was closed again/);
    expect(
      addLabels.mock.calls.map((x) => (x[0] as { issue_number: number }).issue_number),
    ).toEqual([3, 4]);
    expect(update).toHaveBeenCalledWith({ owner: "o", repo: "r", pull_number: 3, state: "closed" });
  });

  it("leaves issues the run opened alone", async () => {
    const { ctx: c, addLabels } = ctx({ escalation: { regressions: 1 } });
    (c.toolState as { createdTargets?: Set<number> }).createdTargets = new Set([9]);
    await reapplyRequiredPrLabels(c);
    expect(addLabels).not.toHaveBeenCalled();
  });

  it("does nothing when the run opened none, or nothing is required", async () => {
    const { ctx: c, addLabels } = ctx({ escalation: { regressions: 1 } });
    await reapplyRequiredPrLabels(c);
    const clean = ctx({});
    (clean.ctx.toolState as { createdPullRequests?: Set<number> }).createdPullRequests = new Set([
      3,
    ]);
    await reapplyRequiredPrLabels(clean.ctx);
    expect(addLabels).not.toHaveBeenCalled();
    expect(clean.addLabels).not.toHaveBeenCalled();
  });
});
