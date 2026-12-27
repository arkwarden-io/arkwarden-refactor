import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { LocalToolContext } from "#app/mcp/localContext";
import { buildConcernResult } from "#app/mcp/terraform/concernResult";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { type Concern, concernKeyOf, SEVERITY_RANK } from "#app/scan/index";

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

// A bare toolState bag, plus what names the remediation branch.
function fakeCtx(over: Partial<LocalToolContext> = {}): LocalToolContext {
  return { toolState: {}, payload: {}, tmpdir: tmpdir(), ...over } as unknown as LocalToolContext;
}

function withTmpCwd(fn: (cwd: string) => void): void {
  const cwd = mkdtempSync(join(tmpdir(), "concern-result-"));
  try {
    fn(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe("buildConcernResult", () => {
  it("captures the FULL, severity-unfiltered baseline (ids + keys) before filtering", () => {
    withTmpCwd((cwd) => {
      const ctx = fakeCtx();
      const raw = [
        concern({ id: "crit", severity: "critical", location: { file: "a.tf", line: 1 } }),
        concern({ id: "informational", severity: "info", location: { file: "b.tf", line: 2 } }),
      ];
      const result = buildConcernResult(ctx, raw, {
        cwd,
        minRank: SEVERITY_RANK.high,
        grouping: "file",
        autonomyThreshold: "high",
      });
      // baseline holds BOTH (unfiltered); active drops the sub-threshold 'info' one.
      expect(ctx.toolState.scanSession?.baselineConcernIds).toEqual(["crit", "informational"]);
      expect(ctx.toolState.scanSession?.baselineConcernKeys).toEqual(raw.map(concernKeyOf));
      expect(result.active.map((c) => c.id)).toEqual(["crit"]);
    });
  });

  it("remembers each group's branch and concern ids, and that a scan reported concerns", () => {
    withTmpCwd((cwd) => {
      const ctx = fakeCtx();
      const opts = {
        cwd,
        minRank: SEVERITY_RANK.low,
        grouping: "file" as const,
        autonomyThreshold: "high" as const,
      };
      const first = [
        concern({ id: "a1", location: { file: "a.tf", line: 1 } }),
        concern({ id: "a2", rule_id: "trivy:AVD-AWS-0090", location: { file: "a.tf", line: 9 } }),
      ];
      const { groups } = buildConcernResult(ctx, first, opts);
      const session = scanSessionOf(ctx.toolState);
      expect(session.scanReportedConcerns).toBe(true);
      expect(session.remediationGroups).toEqual([
        { id: groups[0]?.id, branch: groups[0]?.branch, concern_ids: ["a1", "a2"] },
      ]);
      // the re-scan after the fix comes back clean: the group, and the fact that there was
      // something to fix, are not forgotten
      buildConcernResult(ctx, [], opts);
      expect(session.scanReportedConcerns).toBe(true);
      expect(session.remediationGroups).toHaveLength(1);
      // and a later sighting of the same branch with other ids never narrows what it must clear
      buildConcernResult(ctx, [first[0] as Concern], opts);
      expect(session.remediationGroups?.[0]?.concern_ids).toEqual(["a1", "a2"]);
    });
  });

  it("a scan that reported nothing leaves scanReportedConcerns unset", () => {
    withTmpCwd((cwd) => {
      const ctx = fakeCtx();
      buildConcernResult(ctx, [], {
        cwd,
        minRank: SEVERITY_RANK.low,
        grouping: "file",
        autonomyThreshold: "high",
      });
      expect(scanSessionOf(ctx.toolState).scanReportedConcerns).toBeUndefined();
      expect(scanSessionOf(ctx.toolState).baselineConcernKeys).toEqual([]);
    });
  });

  it("baselineMode 'merge' joins an existing baseline instead of clobbering it", () => {
    withTmpCwd((cwd) => {
      const ctx = fakeCtx();
      const opts = {
        cwd,
        minRank: SEVERITY_RANK.low,
        grouping: "file" as const,
        autonomyThreshold: "high" as const,
      };
      // full scan first…
      const scanned = [
        concern({ id: "scan-a", location: { file: "a.tf", line: 1 } }),
        concern({
          id: "scan-b",
          rule_id: "trivy:AVD-AWS-0090",
          location: { file: "b.tf", line: 2 },
        }),
      ];
      buildConcernResult(ctx, scanned, opts);
      // …then a narrow source (drift / external feed) merges rather than replaces,
      // so verify's regression diff still knows about the scan's concerns.
      const drift = [
        concern({
          id: "drift-x",
          source: "reviewer",
          rule_id: "reviewer:drift",
          location: { file: "c.tf", line: 3 },
        }),
      ];
      buildConcernResult(ctx, drift, { ...opts, baselineMode: "merge" });
      expect(ctx.toolState.scanSession?.baselineConcernIds).toEqual([
        "scan-a",
        "scan-b",
        "drift-x",
      ]);
      // …while the default still replaces (a re-scan resets the baseline).
      buildConcernResult(ctx, drift, opts);
      expect(ctx.toolState.scanSession?.baselineConcernIds).toEqual(["drift-x"]);
    });
  });

  it("drops non-Terraform concerns from active (but they stay in the baseline)", () => {
    withTmpCwd((cwd) => {
      const ctx = fakeCtx();
      const raw = [
        concern({ id: "tf", location: { file: "main.tf", line: 1 } }),
        concern({ id: "doc", location: { file: "README.md", line: 1 } }),
      ];
      const result = buildConcernResult(ctx, raw, {
        cwd,
        minRank: SEVERITY_RANK.low,
        grouping: "file",
        autonomyThreshold: "high",
      });
      expect(result.active.map((c) => c.id)).toEqual(["tf"]);
      expect(ctx.toolState.scanSession?.baselineConcernIds).toEqual(["tf", "doc"]);
    });
  });

  it("honours the diff-scope inScope predicate", () => {
    withTmpCwd((cwd) => {
      const ctx = fakeCtx();
      const raw = [
        concern({ id: "in", location: { file: "a.tf", line: 1 } }),
        concern({ id: "out", location: { file: "b.tf", line: 1 } }),
      ];
      const result = buildConcernResult(ctx, raw, {
        cwd,
        minRank: SEVERITY_RANK.low,
        grouping: "file",
        autonomyThreshold: "high",
        inScope: (c) => c.location.file === "a.tf",
      });
      expect(result.active.map((c) => c.id)).toEqual(["in"]);
    });
  });

  it("tallies by severity and groups by file", () => {
    withTmpCwd((cwd) => {
      const ctx = fakeCtx();
      const raw = [
        concern({ id: "1", severity: "high", location: { file: "a.tf", line: 1 } }),
        concern({ id: "2", severity: "high", location: { file: "a.tf", line: 9 } }),
        concern({ id: "3", severity: "low", location: { file: "b.tf", line: 1 } }),
      ];
      const result = buildConcernResult(ctx, raw, {
        cwd,
        minRank: SEVERITY_RANK.low,
        grouping: "file",
        autonomyThreshold: "high",
      });
      expect(result.bySeverity).toEqual({ high: 2, low: 1 });
      // one group per file (a.tf, b.tf)
      expect(result.groups).toHaveLength(2);
    });
  });

  it("names each group's branch for the base its PR targets", () => {
    // the same single-file fix aimed at two bases named one branch, and the
    // second run improvised `remediate/<id>-6` / `arkwarden/remediate-<id>`
    withTmpCwd((cwd) => {
      const raw = [
        concern({ id: "1", severity: "low", location: { file: "a.tf", line: 1 } }),
        concern({ id: "2", severity: "low", location: { file: "b.tf", line: 1 } }),
      ];
      const run = (over: Partial<LocalToolContext>) =>
        buildConcernResult(fakeCtx(over), raw, {
          cwd,
          minRank: SEVERITY_RANK.low,
          grouping: "file",
          autonomyThreshold: "high",
        });
      const repo = { data: { default_branch: "main" } };
      const onDefault = run({ repo });
      const onRelease = run({
        repo,
        toolState: { initialHead: { kind: "branch", name: "release/2.x" } },
      } as Partial<LocalToolContext>);
      const id = onDefault.groups[0]?.id;
      expect(onDefault.groups[0]?.branch).toBe(`remediate/${id}`);
      expect(onRelease.groups[0]?.branch).toMatch(
        new RegExp(`^remediate/${id}--release-2\\.x-[0-9a-f]{8}$`),
      );
      expect(onRelease.batchPlan.batch_branch).toMatch(
        /^remediate\/batch-[0-9a-f]{12}--release-2\.x-[0-9a-f]{8}$/,
      );
    });
  });

  it("keeps the branch of a remediation PR already open for the group and base", () => {
    // a PR opened before the base suffix existed is `remediate/<id>`; naming the
    // group anything else opened a duplicate PR beside it
    withTmpCwd((cwd) => {
      const raw = [
        concern({ id: "1", severity: "low", location: { file: "a.tf", line: 1 } }),
        concern({ id: "2", severity: "low", location: { file: "b.tf", line: 1 } }),
      ];
      const ctx = () =>
        fakeCtx({
          repo: { data: { default_branch: "main" } },
          toolState: { initialHead: { kind: "branch", name: "release/2.x" } },
        } as Partial<LocalToolContext>);
      const opts = {
        cwd,
        minRank: SEVERITY_RANK.low,
        grouping: "file",
        autonomyThreshold: "high",
      } as const;
      const fresh = buildConcernResult(ctx(), raw, opts);
      const [a, b] = fresh.groups;
      const batchId = fresh.batchPlan.batch_branch?.match(/^remediate\/(batch-[0-9a-f]{12})/)?.[1];
      const result = buildConcernResult(ctx(), raw, {
        ...opts,
        openRemediationPrs: [
          { head: `remediate/${a?.id}`, base: "release/2.x" },
          // same group, another base: not this run's PR
          { head: `remediate/${b?.id}`, base: "release-2.x" },
          { head: `remediate/${batchId}--release-2.x`, base: "release/2.x" },
        ],
      });
      expect(result.groups[0]?.branch).toBe(`remediate/${a?.id}`);
      expect(result.groups[1]?.branch).toBe(b?.branch);
      expect(result.batchPlan.batch_branch).toBe(`remediate/${batchId}--release-2.x`);
    });
  });

  it("a targeted run groups only the dispatched concern, on a branch of its own", () => {
    // a dispatch for one concern in a file holding eight was handed the whole file's group:
    // the push gate then demanded all eight be fixed, and the PR's marker named all eight
    withTmpCwd((cwd) => {
      const raw = [
        concern({ id: "aaa111", location: { file: "main.tf", line: 1 } }),
        concern({
          id: "bbb222",
          rule_id: "checkov:CKV_AWS_17",
          location: { file: "main.tf", line: 9 },
        }),
        concern({
          id: "ccc333",
          rule_id: "checkov:CKV_AWS_24",
          location: { file: "main.tf", line: 20 },
        }),
      ];
      const opts = {
        cwd,
        minRank: SEVERITY_RANK.low,
        grouping: "file",
        autonomyThreshold: "high",
      } as const;
      const whole = buildConcernResult(fakeCtx(), raw, opts);
      const ctx = fakeCtx({ payload: { concernIds: ["bbb222"] } } as Partial<LocalToolContext>);
      const targeted = buildConcernResult(ctx, raw, opts);

      expect(targeted.groups.map((g) => g.concern_ids)).toEqual([["bbb222"]]);
      expect(targeted.groups[0]?.rule_ids).toEqual(["checkov:CKV_AWS_17"]);
      // not the file's branch: a dispatch for another concern in main.tf must not share it
      expect(targeted.groups[0]?.branch).not.toBe(whole.groups[0]?.branch);
      expect(scanSessionOf(ctx.toolState).remediationGroups).toEqual([
        { id: targeted.groups[0]?.id, branch: targeted.groups[0]?.branch, concern_ids: ["bbb222"] },
      ]);
      // every concern is still reported; only what a PR may carry is narrowed
      expect(targeted.active.map((c) => c.id).sort()).toEqual(["aaa111", "bbb222", "ccc333"]);
    });
  });

  it("a targeted run gives each dispatched concern its own group and branch", () => {
    withTmpCwd((cwd) => {
      const raw = [
        concern({ id: "aaa111", location: { file: "main.tf", line: 1 } }),
        concern({
          id: "bbb222",
          rule_id: "checkov:CKV_AWS_17",
          location: { file: "main.tf", line: 9 },
        }),
        concern({ id: "ccc333", location: { file: "other.tf", line: 1 } }),
      ];
      const ctx = fakeCtx({
        payload: { concernIds: ["bbb222", "aaa111", "not-in-scan"] },
      } as Partial<LocalToolContext>);
      const { groups } = buildConcernResult(ctx, raw, {
        cwd,
        minRank: SEVERITY_RANK.low,
        grouping: "file",
        autonomyThreshold: "high",
      });
      expect(groups.map((g) => g.concern_ids).sort()).toEqual([["aaa111"], ["bbb222"]]);
      expect(new Set(groups.map((g) => g.branch)).size).toBe(2);
    });
  });
});

describe("buildConcernResult — seed caps and priority", () => {
  it("caps the active set but keeps the capped concerns in the verify baseline", () => {
    withTmpCwd((cwd) => {
      const ctx = fakeCtx();
      const raw = Array.from({ length: 4 }, (_, i) =>
        concern({ id: `n${i}`, rule_id: "trivy:NOISY", location: { file: `f${i}.tf`, line: 1 } }),
      );
      const result = buildConcernResult(ctx, raw, {
        cwd,
        minRank: SEVERITY_RANK.low,
        grouping: "file",
        autonomyThreshold: "high",
        seedCaps: { maxPerRule: 2, maxTotal: 50 },
      });
      expect(result.active).toHaveLength(2);
      expect(result.groups).toHaveLength(2);
      expect(result.capped?.cappedByRule).toEqual({ "trivy:NOISY": 2 });
      // a capped concern the re-scan still sees must not read as a regression
      expect(scanSessionOf(ctx.toolState).baselineConcernIds).toHaveLength(4);
    });
  });

  it("labels groups with a priority band only when signals are supplied", () => {
    withTmpCwd((cwd) => {
      const raw = [concern({ id: "a", location: { file: "a.tf", line: 1 } })];
      const opts = {
        cwd,
        minRank: SEVERITY_RANK.low,
        grouping: "file" as const,
        autonomyThreshold: "high" as const,
      };
      expect(buildConcernResult(fakeCtx(), raw, opts).groups[0]?.priority).toBeUndefined();
      const withSignals = buildConcernResult(fakeCtx(), raw, {
        ...opts,
        priority: {
          reintroducedKeys: new Set(),
          baselineKeys: null,
          changedFiles: new Set(["a.tf"]),
        },
      });
      expect(withSignals.groups[0]?.priority).toBe("changed-new");
    });
  });
});
