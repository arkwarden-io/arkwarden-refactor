import { describe, expect, it } from "vitest";
import type { FoldGroup } from "#app/mcp/terraform/folder";
import { belongsToGroup, blame, describeChanges, foldSummary } from "#app/mcp/terraform/foldPlan";

const QUEUES: FoldGroup = {
  address: "aws_sqs_queue.queues",
  type: "aws_sqs_queue",
  name: "queues",
  file: "sqs.tf",
  keys: ["a", "b", "c"],
  fields: ["name"],
};
const GROUPS = [
  QUEUES,
  {
    address: "aws_cloudwatch_log_group.logs",
    type: "aws_cloudwatch_log_group",
    name: "logs",
    file: "logs.tf",
    keys: ["api", "web", "worker"],
    fields: [],
  },
];

describe("belongsToGroup", () => {
  it.each([
    ['aws_sqs_queue.queues["a"]', true],
    ["aws_sqs_queue.queues", true],
    ["aws_sqs_queue.a", true],
    ["aws_sqs_queue.c", true],
    // a queue the fold did not touch
    ["aws_sqs_queue.audit", false],
    // another type with a label that is one of the keys
    ["aws_sns_topic.a", false],
    // inside a module, whichever way the module is addressed
    ['module.net.aws_sqs_queue.queues["b"]', true],
    ['module.net["eu"].aws_sqs_queue.a', true],
    ['module.net["a.b"].aws_sqs_queue.audit', false],
    ["data.aws_sqs_queue.a", false],
  ])("%s -> %s", (address, expected) => {
    expect(belongsToGroup(address, QUEUES)).toBe(expected);
  });
});

describe("blame", () => {
  it("splits a plan's changes by the group they belong to, and what belongs to none", () => {
    const out = blame(
      [
        { address: 'aws_sqs_queue.queues["a"]', action: "update" },
        { address: "aws_cloudwatch_log_group.web", action: "delete" },
        { address: 'aws_sqs_queue.queues["c"]', action: "create" },
        { address: "aws_iam_role.ci", action: "update" },
      ],
      GROUPS,
    );
    expect([...out.byGroup.keys()]).toEqual([QUEUES.address, "aws_cloudwatch_log_group.logs"]);
    expect(out.byGroup.get(QUEUES.address)).toHaveLength(2);
    expect(out.unattributed).toEqual([{ address: "aws_iam_role.ci", action: "update" }]);
  });
});

describe("describeChanges", () => {
  it("lists the first few and counts the rest", () => {
    const changes = ["a", "b", "c", "d", "e", "f"].map((n) => ({
      address: `x.${n}`,
      action: "update",
    }));
    expect(describeChanges(changes)).toBe(
      "update `x.a`, update `x.b`, update `x.c`, update `x.d`, and 2 more",
    );
  });
});

describe("foldSummary", () => {
  it("states the plan, each fold with its keys, what was left, and the moves of what was kept", () => {
    const text = foldSummary({
      accepted: [QUEUES],
      moves: [
        { from: "aws_sqs_queue.a", to: 'aws_sqs_queue.queues["a"]' },
        { from: "aws_cloudwatch_log_group.api", to: 'aws_cloudwatch_log_group.logs["api"]' },
      ],
      rejected: [{ address: "aws_cloudwatch_log_group.logs", reason: "the plan showed an update" }],
      plan: { moved: 3, add: 0, change: 0, destroy: 0 },
    });
    expect(text).toContain("only moves (+0 ~0 -0, 3 moved)");
    expect(text).toContain("Folded 3 `aws_sqs_queue` resources into `aws_sqs_queue.queues`");
    expect(text).toContain("`a`, `b`, `c`");
    expect(text).toContain("(`name`) is a local");
    expect(text).toContain(
      "Left as separate resources: `aws_cloudwatch_log_group.logs`, the plan showed an update",
    );
    expect(text).toContain('`aws_sqs_queue.a` → `aws_sqs_queue.queues["a"]`');
    expect(text).not.toContain("log_group.api");
  });

  it("claims no plan when nothing was kept", () => {
    const text = foldSummary({
      accepted: [],
      moves: [],
      rejected: [{ address: "x.y", reason: "no plan" }],
      plan: { moved: 0, add: 0, change: 0, destroy: 0 },
    });
    expect(text).not.toContain("only moves");
    expect(text).not.toContain("<details>");
  });
});
