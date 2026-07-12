import { describe, expect, it } from "vitest";
import {
  captureProvenFix,
  coerceLibrary,
  dedupeCaptures,
  findingTypeOf,
  loadFixMemory,
  matchPatternsForConcerns,
  mergeFixMemory,
  parseFixMemory,
  type ProvenFixPattern,
  serializeFixMemory,
} from "#app/mcp/terraform/fixMemory";
import type { Concern } from "#app/mcp/terraform/types";

function concern(over: Partial<Concern> = {}): Concern {
  return {
    id: "abc123",
    source: "trivy",
    rule_id: "trivy:AVD-AWS-0088",
    severity: "high",
    category: "security",
    evidence: "S3 bucket does not have server-side encryption configured",
    location: { file: "main.tf", line: 12 },
    remediation_hint: "Add a server_side_encryption_configuration block",
    code_snippet: 'resource "aws_s3_bucket" "logs" {',
    ...over,
  };
}

describe("findingTypeOf", () => {
  it("is source|bareRule, file-independent, with the source prefix stripped", () => {
    expect(findingTypeOf(concern())).toBe("trivy|AVD-AWS-0088");
    // same rule in another file → same type (the whole point of reuse)
    expect(findingTypeOf(concern({ location: { file: "other.tf", line: 1 } }))).toBe(
      "trivy|AVD-AWS-0088",
    );
  });

  it("leaves a rule id that isn't self-namespaced intact", () => {
    expect(findingTypeOf(concern({ source: "checkov", rule_id: "CKV_AWS_18" }))).toBe(
      "checkov|CKV_AWS_18",
    );
  });
});

describe("captureProvenFix", () => {
  it("captures identity + guidance, no stats", () => {
    const p = captureProvenFix(concern({ canonical_class: "aws-s3-encryption" }));
    expect(p.finding_type).toBe("trivy|AVD-AWS-0088");
    expect(p.canonical_class).toBe("aws-s3-encryption");
    expect(p.title).toBe("trivy:AVD-AWS-0088");
    expect(p.remediation_hint).toMatch(/server_side_encryption/);
    expect(p.before_example).toMatch(/aws_s3_bucket/);
    expect(p.times_proven).toBeUndefined();
  });

  it("caps oversized description + example", () => {
    const p = captureProvenFix(
      concern({ evidence: "x".repeat(1000), code_snippet: "y".repeat(5000) }),
    );
    expect(p.description?.length).toBeLessThanOrEqual(400);
    expect(p.before_example?.length).toBeLessThanOrEqual(1200);
    expect(p.before_example?.endsWith("…")).toBe(true);
  });
});

describe("dedupeCaptures", () => {
  it("keeps one per finding-type, preferring the one with a before-example", () => {
    const noExample = captureProvenFix(concern({ code_snippet: null }));
    const withExample = captureProvenFix(concern({ code_snippet: 'resource "x" "y" {' }));
    const out = dedupeCaptures([noExample, withExample]);
    expect(out).toHaveLength(1);
    expect(out[0]?.before_example).toMatch(/resource/);
  });
});

describe("matchPatternsForConcerns", () => {
  const library: ProvenFixPattern[] = [
    { ...captureProvenFix(concern()), last_proven: "2026-07-10T00:00:00Z", times_proven: 3 },
    {
      ...captureProvenFix(concern({ source: "checkov", rule_id: "CKV_AWS_18" })),
      last_proven: "2026-07-11T00:00:00Z",
      times_proven: 1,
    },
  ];

  it("returns only patterns whose type is in the current scan", () => {
    const matched = matchPatternsForConcerns(library, [concern()]);
    expect(matched.map((p) => p.finding_type)).toEqual(["trivy|AVD-AWS-0088"]);
  });

  it("excludes disabled patterns", () => {
    const disabled = library.map((p) => ({ ...p, disabled: true }));
    expect(matchPatternsForConcerns(disabled, [concern()])).toHaveLength(0);
  });

  it("sorts by most-recently-proven first", () => {
    const both = [concern(), concern({ source: "checkov", rule_id: "CKV_AWS_18" })];
    const matched = matchPatternsForConcerns(library, both);
    expect(matched.map((p) => p.finding_type)).toEqual([
      "checkov|CKV_AWS_18",
      "trivy|AVD-AWS-0088",
    ]);
  });

  it("de-duplicates a repeated finding-type in the scan", () => {
    const matched = matchPatternsForConcerns(library, [concern(), concern()]);
    expect(matched).toHaveLength(1);
  });
});

describe("mergeFixMemory", () => {
  it("adds a new type with times_proven=1", () => {
    const merged = mergeFixMemory([], [captureProvenFix(concern())], "2026-07-11T00:00:00Z");
    expect(merged[0]?.times_proven).toBe(1);
    expect(merged[0]?.repos_count).toBe(1);
    expect(merged[0]?.last_proven).toBe("2026-07-11T00:00:00Z");
  });

  it("bumps an existing type and refreshes guidance", () => {
    const first = mergeFixMemory([], [captureProvenFix(concern())], "2026-07-10T00:00:00Z");
    const merged = mergeFixMemory(
      first,
      [captureProvenFix(concern({ remediation_hint: "sharper hint" }))],
      "2026-07-11T00:00:00Z",
    );
    expect(merged[0]?.times_proven).toBe(2);
    expect(merged[0]?.remediation_hint).toBe("sharper hint");
    expect(merged[0]?.last_proven).toBe("2026-07-11T00:00:00Z");
  });

  it("keeps a locally-retired pattern retired after a fresh proof", () => {
    const existing: ProvenFixPattern[] = [
      { ...captureProvenFix(concern()), disabled: true, times_proven: 1 },
    ];
    const merged = mergeFixMemory(existing, [captureProvenFix(concern())], "2026-07-11T00:00:00Z");
    expect(merged[0]?.disabled).toBe(true);
  });
});

describe("serialize / parse round-trip", () => {
  it("round-trips patterns", () => {
    const patterns = [captureProvenFix(concern())];
    const file = serializeFixMemory(patterns, "2026-07-11T00:00:00Z");
    expect(file.version).toBe(1);
    const parsed = parseFixMemory(JSON.stringify(file));
    expect(parsed).toEqual(patterns);
  });

  it("returns null on malformed JSON, [] on a missing local file", () => {
    expect(parseFixMemory("not json")).toBeNull();
    expect(parseFixMemory("{}")).toBeNull();
    expect(loadFixMemory("/no/such/dir/xyz")).toEqual([]);
  });

  it("drops structurally-invalid entries", () => {
    const raw = JSON.stringify({
      version: 1,
      patterns: [captureProvenFix(concern()), { finding_type: "" }, { title: "no type" }, 42],
    });
    expect(parseFixMemory(raw)).toHaveLength(1);
  });

  it("re-caps an oversized before-example from an untrusted file", () => {
    const raw = JSON.stringify({
      version: 1,
      patterns: [{ ...captureProvenFix(concern()), before_example: "z".repeat(5000) }],
    });
    const parsed = parseFixMemory(raw);
    expect(parsed?.[0]?.before_example?.length).toBeLessThanOrEqual(1200);
  });
});

describe("coerceLibrary", () => {
  it("keeps valid entries, drops junk, tolerates a non-array", () => {
    expect(coerceLibrary([captureProvenFix(concern()), null, "x"])).toHaveLength(1);
    expect(coerceLibrary("nope")).toEqual([]);
    expect(coerceLibrary(undefined)).toEqual([]);
  });
});
