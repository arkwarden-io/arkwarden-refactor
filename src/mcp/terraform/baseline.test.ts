import { describe, expect, it } from "vitest";
import { evaluateGate, parseBaseline, serializeBaseline } from "#app/mcp/terraform/baseline";
import { type Concern, concernKeyOf } from "#app/mcp/terraform/types";

function concern(overrides: Partial<Concern> = {}): Concern {
  return {
    id: "abc123def456",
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

describe("serializeBaseline / parseBaseline", () => {
  it("round-trips the line-independent keys, deduped + sorted", () => {
    const a = concern({ id: "a", rule_id: "trivy:A", location: { file: "a.tf", line: 1 } });
    const b = concern({ id: "b", rule_id: "trivy:B", location: { file: "b.tf", line: 2 } });
    const file = serializeBaseline([a, b, a], "2026-06-16");
    expect(file.version).toBe(1);
    expect(file.keys).toEqual([concernKeyOf(a), concernKeyOf(b)].sort());
    const parsed = parseBaseline(JSON.stringify(file));
    expect(parsed?.has(concernKeyOf(a))).toBe(true);
  });

  it("returns null for malformed or shapeless JSON", () => {
    expect(parseBaseline("not json")).toBeNull();
    expect(parseBaseline("{}")).toBeNull();
    expect(parseBaseline(JSON.stringify({ keys: "nope" }))).toBeNull();
  });
});

describe("evaluateGate", () => {
  it("with no baseline, gates on any high/critical (default High)", () => {
    const high = concern({ id: "h", severity: "high" });
    const low = concern({
      id: "l",
      severity: "low",
      rule_id: "tflint:x",
      location: { file: "x.tf", line: 1 },
    });
    const gate = evaluateGate([high, low], null);
    expect(gate.hasBaseline).toBe(false);
    expect(gate.newConcerns).toHaveLength(2); // everything is "new"
    expect(gate.gating).toHaveLength(1); // only the high fails the gate
    expect(gate.pass).toBe(false);
  });

  it("passes when only low/medium are new", () => {
    const med = concern({ id: "m", severity: "medium" });
    expect(evaluateGate([med], null).pass).toBe(true);
  });

  it("fails only on NEW high/critical above a baseline", () => {
    const known = concern({ id: "known", severity: "critical" });
    const fresh = concern({
      id: "fresh",
      severity: "high",
      rule_id: "trivy:NEW",
      location: { file: "new.tf", line: 9 },
    });
    const baseline = new Set([concernKeyOf(known)]);
    const gate = evaluateGate([known, fresh], baseline);
    expect(gate.newConcerns.map((c) => c.id)).toEqual(["fresh"]);
    expect(gate.gating.map((c) => c.id)).toEqual(["fresh"]);
    expect(gate.pass).toBe(false);
  });

  it("passes when the only high/critical findings are already in the baseline", () => {
    const known = concern({ id: "known", severity: "critical" });
    const gate = evaluateGate([known], new Set([concernKeyOf(known)]));
    expect(gate.newConcerns).toHaveLength(0);
    expect(gate.pass).toBe(true);
  });
});
