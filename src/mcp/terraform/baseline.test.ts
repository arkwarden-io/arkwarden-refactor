import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BASELINE_FILENAME,
  baselineDelta,
  evaluateGate,
  loadResolvedLedger,
  nextBaseline,
  parseBaseline,
  parseBaselineFile,
  serializeBaseline,
  writeBaseline,
} from "#app/mcp/terraform/baseline";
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

describe("nextBaseline — the resolved ledger", () => {
  const a = concern({ id: "a", rule_id: "trivy:A", location: { file: "a.tf", line: 1 } });
  const b = concern({ id: "b", rule_id: "trivy:B", location: { file: "b.tf", line: 2 } });

  it("records a previously accepted key that is gone, with what it stood for", () => {
    const first = nextBaseline([a, b], null, "2026-08-01");
    expect(first.resolved).toBeUndefined();
    expect(first.index?.[concernKeyOf(a)]).toEqual({ rule_id: "trivy:A", file: "a.tf" });

    const second = nextBaseline([b], first, "2026-09-01");
    expect(second.keys).toEqual([concernKeyOf(b)]);
    expect(second.resolved).toEqual([
      { key: concernKeyOf(a), resolved_at: "2026-09-01", rule_id: "trivy:A", file: "a.tf" },
    ]);
  });

  it("keeps a ledger entry's original date across later writes", () => {
    const first = nextBaseline([a, b], null, "2026-08-01");
    const second = nextBaseline([b], first, "2026-09-01");
    const third = nextBaseline([b], second, "2026-10-01");
    expect(third.resolved?.[0]?.resolved_at).toBe("2026-09-01");
  });

  it("drops a ledger entry whose finding is back and re-accepted", () => {
    const first = nextBaseline([a, b], null, "2026-08-01");
    const second = nextBaseline([b], first, "2026-09-01");
    const third = nextBaseline([a, b], second, "2026-10-01");
    expect(third.resolved).toBeUndefined();
    expect(third.keys).toContain(concernKeyOf(a));
  });

  it("round-trips through parseBaselineFile and tolerates a malformed ledger", () => {
    const written = nextBaseline([b], nextBaseline([a, b], null, "2026-08-01"), "2026-09-01");
    expect(parseBaselineFile(JSON.stringify(written))).toEqual(written);
    const garbage = JSON.stringify({ keys: ["k"], resolved: [{ key: 1 }, "x"], index: [] });
    expect(parseBaselineFile(garbage)).toEqual({ version: 1, keys: ["k"] });
  });

  it("writeBaseline carries the ledger forward from the file on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "baseline-ledger-"));
    try {
      writeBaseline(dir, [a, b], "2026-08-01");
      writeBaseline(dir, [b], "2026-09-01");
      const onDisk = JSON.parse(readFileSync(join(dir, BASELINE_FILENAME), "utf-8"));
      expect(onDisk.resolved).toEqual([
        { key: concernKeyOf(a), resolved_at: "2026-09-01", rule_id: "trivy:A", file: "a.tf" },
      ]);
      expect(loadResolvedLedger(dir)).toEqual(new Map([[concernKeyOf(a), "2026-09-01"]]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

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

describe("baselineDelta", () => {
  it("splits the active set into added / fixed / unchanged by line-independent key", () => {
    const carried = concern({ rule_id: "trivy:A", location: { file: "a.tf", line: 1 } });
    const fresh = concern({ rule_id: "trivy:B", location: { file: "b.tf", line: 1 } });
    // baseline knew only `carried`; `fresh` is new, nothing was fixed.
    const delta = baselineDelta([carried, fresh], new Set([concernKeyOf(carried)]));
    expect(delta).toEqual({ added: 1, fixed: 0, unchanged: 1 });
  });

  it("counts a baseline key absent from the active set as fixed", () => {
    const carried = concern({ rule_id: "trivy:A", location: { file: "a.tf", line: 1 } });
    const goneKey = concernKeyOf(
      concern({ rule_id: "trivy:Z", location: { file: "z.tf", line: 1 } }),
    );
    const delta = baselineDelta([carried], new Set([concernKeyOf(carried), goneKey]));
    expect(delta).toEqual({ added: 0, fixed: 1, unchanged: 1 });
  });

  it("matches on the key, so a line shift is neither a new finding nor a fix", () => {
    const before = concern({ rule_id: "trivy:A", location: { file: "a.tf", line: 5 } });
    const shifted = concern({ rule_id: "trivy:A", location: { file: "a.tf", line: 42 } });
    const delta = baselineDelta([shifted], new Set([concernKeyOf(before)]));
    expect(delta).toEqual({ added: 0, fixed: 0, unchanged: 1 });
  });
});
