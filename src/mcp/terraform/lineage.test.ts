import { describe, expect, it } from "vitest";
import { findReintroduced, lineageKeyOf, lineageResolver } from "#app/mcp/terraform/lineage";
import { type Concern, concernKeyOf } from "#app/mcp/terraform/types";

function concern(overrides: Partial<Concern> = {}): Concern {
  return {
    id: "c1",
    source: "trivy",
    rule_id: "trivy:AVD-AWS-0088",
    severity: "high",
    category: "security",
    evidence: "S3 bucket is not encrypted",
    location: { file: "main.tf", line: 2 },
    remediation_hint: null,
    ...overrides,
  };
}

const TWO_BUCKETS = [
  'resource "aws_s3_bucket" "logs" {',
  '  bucket = "logs"',
  "}",
  "",
  'resource "aws_s3_bucket" "data" {',
  '  bucket = "data"',
  "}",
].join("\n");

describe("lineage keys", () => {
  const read = (file: string) => (file === "main.tf" ? TWO_BUCKETS : null);

  it("tells two resources in one file apart, where the per-file key cannot", () => {
    const logs = concern({ id: "a", location: { file: "main.tf", line: 2 } });
    const data = concern({ id: "b", location: { file: "main.tf", line: 6 } });
    expect(concernKeyOf(logs)).toBe(concernKeyOf(data));
    const keyOf = lineageResolver(read);
    expect(keyOf(logs)).not.toBe(keyOf(data));
  });

  it("survives a line shift inside the same resource", () => {
    const keyOf = lineageResolver(read);
    const before = concern({ location: { file: "main.tf", line: 1 } });
    const after = concern({ location: { file: "main.tf", line: 2 } });
    expect(keyOf(before)).toBe(keyOf(after));
  });

  it("degrades to the per-file identity with no reader or no enclosing block", () => {
    const c = concern();
    expect(lineageResolver()(c)).toBe(lineageKeyOf(c, null));
    const outside = concern({ location: { file: "main.tf", line: 4 } });
    expect(lineageResolver(read)(outside)).toBe(lineageKeyOf(outside, null));
  });

  it("reads each file once", () => {
    let reads = 0;
    const keyOf = lineageResolver((file) => {
      reads++;
      return read(file);
    });
    keyOf(concern({ location: { file: "main.tf", line: 2 } }));
    keyOf(concern({ location: { file: "main.tf", line: 6 } }));
    expect(reads).toBe(1);
  });
});

describe("findReintroduced", () => {
  it("flags a concern whose key the ledger records as resolved, with the ledger date", () => {
    const back = concern({ id: "back" });
    const fresh = concern({ id: "fresh", rule_id: "trivy:OTHER" });
    const ledger = new Map([[concernKeyOf(back), "2026-08-01"]]);
    expect(findReintroduced([back, fresh], ledger)).toEqual([
      {
        concern_id: "back",
        rule_id: back.rule_id,
        location: back.location,
        resolved_at: "2026-08-01",
      },
    ]);
  });

  it("is empty with an empty ledger", () => {
    expect(findReintroduced([concern()], new Map())).toEqual([]);
  });
});
