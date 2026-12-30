// The push/PR gate for the modes with no ✗→✓ re-scan (UpdateDependencies, ModernizeDeprecated,
// CostOptimization): validate must have passed on the shipped tree, and the first two need a proof.
import { beforeEach, describe, expect, it, vi } from "vitest";

const shellMock = vi.hoisted(() => vi.fn());
vi.mock("@arkwarden/sandbox/shell", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@arkwarden/sandbox/shell")>();
  // the mocks list names one per line; `-z` git ends each with a NUL instead
  const $ = (...call: [string, string[], ...unknown[]]) => {
    const out = shellMock(...call);
    return call[1].includes("-z") && call[1].includes("--name-only") && typeof out === "string"
      ? out.replaceAll("\n", "\0")
      : out;
  };
  return { ...actual, $ };
});

const tree = vi.hoisted(() => ({ now: "tree-a" }));
vi.mock("#app/mcp/terraform/treeFingerprint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/treeFingerprint")>();
  return { ...actual, proofTreeFingerprint: vi.fn(() => tree.now) };
});
vi.mock("#app/mcp/terraform/refactor/workspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/refactor/workspace")>();
  return { ...actual, planTreeFingerprint: vi.fn(() => tree.now) };
});

import {
  assertChangeValidatedAndProven,
  COST_OPTIMIZATION_MODE,
  REFACTOR_MODE,
  REMEDIATE_MODE,
  UPDATE_DEPENDENCIES_MODE,
} from "#app/mcp/guardrails";
import { MODERNIZE_DEPRECATED_MODE } from "#app/mcp/guardrails/paths";
import type { ToolContext } from "#app/mcp/server";
import type { ScanSession } from "#app/mcp/terraform/scanSession";

const passedOnTree = { passed: true, tree_fingerprint: "tree-a" };
const proposedUnproven: Partial<ScanSession> = { refactorProposedUnproven: true };

function ctx(
  mode: string | undefined,
  scanSession: Partial<ScanSession> = {},
  changed = "main.tf\n",
) {
  shellMock.mockImplementation((_bin: string, args: string[]) =>
    args[0] === "rev-parse" ? "basesha" : changed,
  );
  return {
    toolState: { selectedMode: mode, initialHead: { kind: "branch", name: "main" }, scanSession },
    payload: {},
  } as unknown as ToolContext;
}

beforeEach(() => {
  tree.now = "tree-a";
});

describe("change verification guardrail: validate must have passed on the shipped tree", () => {
  it.each([UPDATE_DEPENDENCIES_MODE, MODERNIZE_DEPRECATED_MODE, COST_OPTIMIZATION_MODE])(
    "%s: refuses a Terraform change when terraform_validate never ran",
    (mode) => {
      expect(() => assertChangeValidatedAndProven(ctx(mode, proposedUnproven))).toThrow(
        /never ran terraform_validate/,
      );
    },
  );

  it.each([UPDATE_DEPENDENCIES_MODE, MODERNIZE_DEPRECATED_MODE, COST_OPTIMIZATION_MODE])(
    "%s: refuses when the last validate failed",
    (mode) => {
      const c = ctx(mode, {
        ...proposedUnproven,
        validation: { passed: false, tree_fingerprint: "tree-a" },
      });
      expect(() => assertChangeValidatedAndProven(c)).toThrow(/did not pass/);
    },
  );

  it.each([UPDATE_DEPENDENCIES_MODE, MODERNIZE_DEPRECATED_MODE, COST_OPTIMIZATION_MODE])(
    "%s: refuses a validate that ran on an earlier tree",
    (mode) => {
      const c = ctx(mode, { ...proposedUnproven, validation: passedOnTree });
      tree.now = "tree-b"; // an edit, or a lock file refresh, after validate
      expect(() => assertChangeValidatedAndProven(c)).toThrow(/changed since terraform_validate/);
    },
  );

  it("refuses a validate whose tree could not be fingerprinted (fails closed)", () => {
    const c = ctx(COST_OPTIMIZATION_MODE, { validation: { passed: true } });
    expect(() => assertChangeValidatedAndProven(c)).toThrow(/changed since terraform_validate/);
  });

  it("CostOptimization ships on a passing validate alone: it claims a saving, not safety", () => {
    expect(() =>
      assertChangeValidatedAndProven(ctx(COST_OPTIMIZATION_MODE, { validation: passedOnTree })),
    ).not.toThrow();
  });

  it("a change to cost.md alone has nothing to validate", () => {
    expect(() =>
      assertChangeValidatedAndProven(ctx(COST_OPTIMIZATION_MODE, {}, "cost.md\n")),
    ).not.toThrow();
  });

  it("a lock file counts as a Terraform change", () => {
    expect(() =>
      assertChangeValidatedAndProven(
        ctx(UPDATE_DEPENDENCIES_MODE, proposedUnproven, "envs/prod/.terraform.lock.hcl\n"),
      ),
    ).toThrow(/never ran terraform_validate/);
  });

  it("a run that changed nothing is not gated", () => {
    expect(() =>
      assertChangeValidatedAndProven(ctx(UPDATE_DEPENDENCIES_MODE, {}, "")),
    ).not.toThrow();
  });

  it.each([REMEDIATE_MODE, REFACTOR_MODE, undefined])(
    "is a no-op in %s (other gates own those modes)",
    (mode) => {
      expect(() => assertChangeValidatedAndProven(ctx(mode))).not.toThrow();
    },
  );
});

describe("change verification guardrail: UpdateDependencies and ModernizeDeprecated need a proof", () => {
  const validated = { validation: passedOnTree };

  it.each([UPDATE_DEPENDENCIES_MODE, MODERNIZE_DEPRECATED_MODE])(
    "%s: refuses a validated change that recorded no proof at all",
    (mode) => {
      expect(() => assertChangeValidatedAndProven(ctx(mode, validated))).toThrow(
        /recorded NO proof/,
      );
    },
  );

  it.each([UPDATE_DEPENDENCIES_MODE, MODERNIZE_DEPRECATED_MODE])(
    "%s: accepts an equivalence verdict (assertRefactorEquivalence judges whether it holds)",
    (mode) => {
      const equivalence = {
        equivalent: true,
        resource_set_equivalent: true,
        arg_names_equivalent: true,
        moves_exhaustive: true,
        moves_detected: 0,
        validate_passed: true,
        fmt_clean: true,
        uncovered_moves: [],
        reasons: [],
      };
      expect(() =>
        assertChangeValidatedAndProven(
          ctx(mode, { ...validated, refactorEquivalence: equivalence }),
        ),
      ).not.toThrow();
    },
  );

  it.each([UPDATE_DEPENDENCIES_MODE, MODERNIZE_DEPRECATED_MODE])(
    "%s: accepts the proposed-unproven marker",
    (mode) => {
      expect(() =>
        assertChangeValidatedAndProven(ctx(mode, { ...validated, ...proposedUnproven })),
      ).not.toThrow();
    },
  );

  it("accepts a reviewed plan that describes the shipped tree, and refuses one of an older tree", () => {
    const reviewed: Partial<ScanSession> = {
      ...validated,
      refactorReviewedPlan: true,
      refactorReviewedPlanFingerprint: "tree-a",
      lastPlanTotals: { to_add: 1, to_change: 1, to_destroy: 0, destructive: 0 },
      lastPlanFingerprint: "tree-a",
    };
    expect(() =>
      assertChangeValidatedAndProven(ctx(UPDATE_DEPENDENCIES_MODE, reviewed)),
    ).not.toThrow();
    const stale = { ...reviewed, lastPlanFingerprint: "tree-0" };
    expect(() => assertChangeValidatedAndProven(ctx(UPDATE_DEPENDENCIES_MODE, stale))).toThrow(
      /recorded NO proof/,
    );
  });

  it("a reviewed-plan marker is not sticky: a later plan, or no recorded binding, voids it", () => {
    const marker: Partial<ScanSession> = {
      ...validated,
      refactorReviewedPlan: true,
      lastPlanTotals: { to_add: 1, to_change: 1, to_destroy: 0, destructive: 0 },
      lastPlanFingerprint: "tree-a",
    };
    // terraform_plan cleared the binding when it recorded the newer plan
    expect(() => assertChangeValidatedAndProven(ctx(UPDATE_DEPENDENCIES_MODE, marker))).toThrow(
      /recorded NO proof/,
    );
    // the binding names a plan that is no longer the last one
    const older = { ...marker, refactorReviewedPlanFingerprint: "tree-0" };
    expect(() => assertChangeValidatedAndProven(ctx(MODERNIZE_DEPRECATED_MODE, older))).toThrow(
      /recorded NO proof/,
    );
  });

  it("a bare plan that changed things proves nothing", () => {
    const bare: Partial<ScanSession> = {
      ...validated,
      lastPlanTotals: { to_add: 2, to_change: 0, to_destroy: 2, destructive: 2 },
      lastPlanPureMove: false,
      lastPlanFingerprint: "tree-a",
    };
    expect(() => assertChangeValidatedAndProven(ctx(MODERNIZE_DEPRECATED_MODE, bare))).toThrow(
      /recorded NO proof/,
    );
  });
});
