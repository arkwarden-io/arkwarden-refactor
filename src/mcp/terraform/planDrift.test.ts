import { describe, expect, it } from "vitest";
import {
  detectDrift,
  driftToConcerns,
  type LocationResolver,
  PlanDocument,
} from "#app/mcp/terraform/planDrift";

const doc = (changes: { address: string; actions: string[] }[]) =>
  PlanDocument.assert({
    resource_changes: changes.map((c) => ({
      address: c.address,
      type: c.address.split(".")[0],
      name: c.address.split(".")[1],
      change: { actions: c.actions },
    })),
  });

describe("detectDrift", () => {
  it("ignores a clean (no-op) plan", () => {
    expect(detectDrift(doc([{ address: "aws_s3_bucket.logs", actions: ["no-op"] }]))).toEqual([]);
    expect(detectDrift(doc([{ address: "aws_s3_bucket.logs", actions: ["read"] }]))).toEqual([]);
  });

  it("classifies each mutating change into a drift kind", () => {
    const items = detectDrift(
      doc([
        { address: "aws_s3_bucket.logs", actions: ["update"] },
        { address: "aws_security_group.web", actions: ["delete"] },
        { address: "aws_instance.api", actions: ["create"] },
        { address: "aws_db_instance.main", actions: ["delete", "create"] },
      ]),
    );
    expect(items.map((i) => [i.address, i.kind])).toEqual([
      ["aws_s3_bucket.logs", "modified"],
      ["aws_security_group.web", "deleted"],
      ["aws_instance.api", "recreated"],
      ["aws_db_instance.main", "replaced"],
    ]);
  });

  it("handles an empty / no-resource_changes document", () => {
    expect(detectDrift(PlanDocument.assert({}))).toEqual([]);
  });
});

describe("driftToConcerns", () => {
  const resolve: LocationResolver = (address) =>
    address === "aws_s3_bucket.logs" ? { file: "main.tf", line: 2 } : null;

  it("maps a located drift item to a reviewer-source correctness concern", () => {
    const [item] = detectDrift(doc([{ address: "aws_s3_bucket.logs", actions: ["update"] }]));
    const { concerns, unlocated } = driftToConcerns(item ? [item] : [], resolve);
    expect(unlocated).toHaveLength(0);
    const c = concerns[0];
    expect(c?.source).toBe("reviewer");
    expect(c?.category).toBe("correctness");
    expect(c?.severity).toBe("medium");
    expect(c?.location).toEqual({ file: "main.tf", line: 2 });
    expect(c?.rule_id).toBe("reviewer:drift-modified-aws_s3_bucket.logs");
    expect(c?.evidence).toMatch(/drifted from code/);
  });

  it("scores a destroy/replace drift higher than a config change", () => {
    const items = detectDrift(
      doc([{ address: "aws_s3_bucket.logs", actions: ["delete", "create"] }]),
    );
    const { concerns } = driftToConcerns(items, () => ({ file: "main.tf", line: 2 }));
    expect(concerns[0]?.severity).toBe("high");
  });

  it("reports a drift item with no matching code as unlocated, never a concern", () => {
    const items = detectDrift(doc([{ address: "aws_instance.gone", actions: ["delete"] }]));
    const { concerns, unlocated } = driftToConcerns(items, resolve);
    expect(concerns).toHaveLength(0);
    expect(unlocated[0]?.address).toBe("aws_instance.gone");
  });
});
