import { describe, expect, it } from "vitest";
import type { Concern } from "#app/mcp/terraform/types";
import { buildFindingAnnotations } from "#app/utils/annotations";

function concern(overrides: Partial<Concern> = {}): Concern {
  return {
    id: "id",
    source: "trivy",
    rule_id: "trivy:AVD-AWS-0088",
    severity: "high",
    category: "security",
    evidence: "S3 bucket is not encrypted",
    location: { file: "main.tf", line: 12 },
    remediation_hint: null,
    ...overrides,
  };
}

describe("buildFindingAnnotations", () => {
  it("marks gating concerns as errors and the rest as warnings", () => {
    const a = concern({ id: "a" });
    const b = concern({ id: "b", location: { file: "x.tf", line: 3 } });
    const out = buildFindingAnnotations([a, b], new Set(["a"]));
    const byTitle = Object.fromEntries(out.map((o) => [o.file, o.level]));
    expect(byTitle["main.tf"]).toBe("error");
    expect(byTitle["x.tf"]).toBe("warning");
  });

  it("folds the remediation hint into the message and anchors to file:line", () => {
    const out = buildFindingAnnotations(
      [concern({ remediation_hint: "Add encryption" })],
      new Set(["id"]),
    );
    expect(out[0]).toMatchObject({
      level: "error",
      message: "S3 bucket is not encrypted — Add encryption",
      title: "Infraweaver: trivy:AVD-AWS-0088",
      file: "main.tf",
      startLine: 12,
    });
  });

  it("orders gating errors first and caps the total", () => {
    const concerns = Array.from({ length: 5 }, (_, i) =>
      concern({ id: `c${i}`, location: { file: `f${i}.tf`, line: i + 1 } }),
    );
    const out = buildFindingAnnotations(concerns, new Set(["c4"]), 2);
    expect(out).toHaveLength(2);
    expect(out[0]?.level).toBe("error"); // c4 sorted to the front, survives the cap
    expect(out[0]?.file).toBe("f4.tf");
  });

  it("skips concerns with no file to anchor to", () => {
    const out = buildFindingAnnotations(
      [concern({ location: { file: "-", line: null } })],
      new Set(),
    );
    expect(out).toEqual([]);
  });
});
describe("buildFindingAnnotations redaction (LLM02)", () => {
  it("scrubs a secret echoed from repo content out of the annotation message", () => {
    const out = buildFindingAnnotations(
      [
        concern({
          evidence:
            "hardcoded token ghp_0123456789abcdefghijABCDEF found in main.tf",
        }),
      ],
      new Set(),
    );
    expect(out[0]?.message).not.toContain("ghp_0123456789abcdefghijABCDEF");
    expect(out[0]?.message).toContain("***");
  });
});
