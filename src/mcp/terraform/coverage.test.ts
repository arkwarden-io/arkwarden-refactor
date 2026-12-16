import { describe, expect, it } from "vitest";
import {
  cappedSummary,
  capSeededConcerns,
  type PrioritySignals,
  prioritizeGroups,
} from "#app/mcp/terraform/coverage";
import { type Concern, concernKeyOf, groupConcerns, type Severity } from "#app/scan/index";

function concern(id: string, file: string, severity: Severity, rule = `trivy:${id}`): Concern {
  return {
    id,
    source: "trivy",
    rule_id: rule,
    severity,
    category: "security",
    evidence: id,
    location: { file, line: 1 },
    remediation_hint: null,
  };
}

const NO_SIGNALS: PrioritySignals = {
  reintroducedKeys: new Set(),
  baselineKeys: null,
  changedFiles: null,
};

describe("prioritizeGroups", () => {
  it("leaves the order untouched when no signal separates the groups", () => {
    const concerns = [concern("a", "a.tf", "high"), concern("b", "b.tf", "high")];
    const groups = groupConcerns(concerns);
    const ordered = prioritizeGroups(groups, concerns, NO_SIGNALS);
    expect(ordered.map((g) => g.id)).toEqual(groups.map((g) => g.id));
    expect(ordered.every((g) => g.priority === "new")).toBe(true);
  });

  it("orders equal-severity groups by band: reintroduced, changed-new, new, changed, known", () => {
    const known = concern("known", "known.tf", "medium");
    const changed = concern("changed", "changed.tf", "medium");
    const fresh = concern("fresh", "fresh.tf", "medium");
    const changedNew = concern("changednew", "changednew.tf", "medium");
    const back = concern("back", "back.tf", "medium");
    const concerns = [known, changed, fresh, changedNew, back];
    const signals: PrioritySignals = {
      reintroducedKeys: new Set([concernKeyOf(back)]),
      baselineKeys: new Set([concernKeyOf(known), concernKeyOf(changed)]),
      changedFiles: new Set(["changed.tf", "changednew.tf"]),
    };
    const ordered = prioritizeGroups(groupConcerns(concerns), concerns, signals);
    expect(ordered.map((g) => g.file)).toEqual([
      "back.tf",
      "changednew.tf",
      "fresh.tf",
      "changed.tf",
      "known.tf",
    ]);
  });

  it("reads the baseline and its ledger by the lineage key, which names the enclosing resource", () => {
    const known = concern("known", "main.tf", "medium");
    const fresh = concern("fresh", "main.tf", "medium", "trivy:other");
    const back = concern("back", "back.tf", "medium");
    const concerns = [known, fresh, back];
    // a version 2 baseline holds a key per rule, file and resource, not the bare scanner-rule-file key
    const lineageOf = (c: Concern) => `resource.${c.id}`;
    const signals: PrioritySignals = {
      lineageOf,
      reintroducedKeys: new Set([lineageOf(back)]),
      baselineKeys: new Set([lineageOf(known)]),
      changedFiles: null,
    };
    const ordered = prioritizeGroups(groupConcerns(concerns), concerns, signals);
    expect(ordered.map((g) => [g.file, g.priority])).toEqual([
      ["back.tf", "reintroduced"],
      ["main.tf", "new"],
    ]);
  });

  it("never lets a band outrank severity", () => {
    const back = concern("back", "back.tf", "low");
    const critical = concern("crit", "crit.tf", "critical");
    const concerns = [back, critical];
    const ordered = prioritizeGroups(groupConcerns(concerns), concerns, {
      ...NO_SIGNALS,
      reintroducedKeys: new Set([concernKeyOf(back)]),
    });
    expect(ordered.map((g) => g.file)).toEqual(["crit.tf", "back.tf"]);
    expect(ordered[1]?.priority).toBe("reintroduced");
  });
});

describe("capSeededConcerns", () => {
  const noisy = Array.from({ length: 8 }, (_, i) =>
    concern(`n${i}`, `n${i}.tf`, i === 7 ? "critical" : "low", "prowler:noisy"),
  );

  it("admits at most maxPerRule per rule, keeping the most severe", () => {
    const { admitted, capped, cappedByRule } = capSeededConcerns(noisy, {
      maxPerRule: 3,
      maxTotal: 50,
    });
    expect(admitted).toHaveLength(3);
    expect(admitted.map((c) => c.id)).toContain("n7");
    expect(capped).toHaveLength(5);
    expect(cappedByRule).toEqual({ "prowler:noisy": 5 });
  });

  it("applies the total cap across rules and keeps the incoming order", () => {
    const mixed = [
      concern("x", "x.tf", "low"),
      concern("y", "y.tf", "high"),
      concern("z", "z.tf", "medium"),
    ];
    const { admitted } = capSeededConcerns(mixed, { maxPerRule: 5, maxTotal: 2 });
    expect(admitted.map((c) => c.id)).toEqual(["y", "z"]);
  });

  it("treats a cap of 0 as no cap", () => {
    expect(capSeededConcerns(noisy, { maxPerRule: 0, maxTotal: 0 }).admitted).toHaveLength(8);
  });

  it("summarises nothing when nothing was held back", () => {
    expect(cappedSummary({ capped: [], cappedByRule: {} })).toBeUndefined();
    expect(cappedSummary(undefined)).toBeUndefined();
  });
});
