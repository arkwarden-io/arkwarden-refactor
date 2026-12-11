/**
 * `terraform/planJudgement.ts` — the verdict the plan tool and the plan-verdict command share.
 */

import { describe, expect, it } from "vitest";
import type { PlanSummary, RootPlan } from "#app/mcp/terraform/plan";
import { judgePlans } from "#app/mcp/terraform/planJudgement";

const summary = (changed: { address: string; action: string }[], moved = 0): PlanSummary => {
  const destructive = changed.filter((c) => c.action === "delete" || c.action === "replace");
  return {
    add: changed.filter((c) => c.action === "create" || c.action === "replace").length,
    change: changed.filter((c) => c.action === "update").length,
    destroy: destructive.length,
    changed,
    destructive,
    hasDestroyOrReplace: destructive.length > 0,
    moved: Array.from({ length: moved }, (_, i) => ({
      address: `a${i}`,
      previousAddress: `b${i}`,
    })),
  };
};
const root = (changed: { address: string; action: string }[], stable = true): RootPlan => ({
  dir: ".",
  summary: summary(changed),
  stable,
});

describe("judgePlans", () => {
  it("is quiet about a small stable plan that destroys nothing stateful", () => {
    const j = judgePlans([root([{ address: "aws_sqs_queue.q", action: "create" }])], []);
    expect(j.escalationReasons).toEqual([]);
    expect(j.blockedDestructive).toEqual([]);
    expect(j.blastRadius.tier).toBe("low");
    expect(j.agg.idempotent).toBe(true);
  });

  it("blocks a stateful replace that allow_replace does not cover, and says it needs a person", () => {
    const j = judgePlans([root([{ address: "aws_db_instance.main", action: "replace" }])], []);
    expect(j.blockedDestructive.map((b) => b.address)).toEqual(["aws_db_instance.main"]);
    expect(j.escalationReasons).toContain("1 stateful resource(s) would be destroyed/replaced");
  });

  it("lets allow_replace cover a stateful replace, which still needs a person", () => {
    const j = judgePlans(
      [root([{ address: "aws_db_instance.main", action: "replace" }])],
      ["aws_db_instance.main"],
    );
    expect(j.blockedDestructive).toEqual([]);
    expect(j.escalationReasons.length).toBe(1);
  });

  it("escalates a plan that reaches into more than one module, or touches more than ten resources", () => {
    const cross = judgePlans(
      [
        root([
          { address: "module.a.aws_vpc.v", action: "update" },
          { address: "module.b.aws_vpc.v", action: "update" },
        ]),
      ],
      [],
    );
    expect(cross.escalationReasons[0]).toMatch(/high blast radius \(2 resources \/ 2 modules\)/);
    const many = judgePlans(
      [
        root(
          Array.from({ length: 11 }, (_, i) => ({
            address: `aws_sqs_queue.q${i}`,
            action: "create",
          })),
        ),
      ],
      [],
    );
    expect(many.blastRadius.tier).toBe("high");
  });

  it("calls a plan whose second run disagreed non-deterministic", () => {
    const j = judgePlans([root([{ address: "aws_sqs_queue.q", action: "create" }], false)], []);
    expect(j.agg.idempotent).toBe(false);
    expect(j.escalationReasons).toContain("non-deterministic plan (perpetual-diff smell)");
  });
});
