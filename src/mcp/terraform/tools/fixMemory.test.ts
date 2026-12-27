import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { LocalToolContext } from "#app/mcp/localContext";
import {
  captureProvenFix,
  FIX_MEMORY_FILENAME,
  type ProvenFixPattern,
  serializeFixMemory,
} from "#app/mcp/terraform/fixMemory";
import type { ScanSession } from "#app/mcp/terraform/scanSession";
import { runFixMemory } from "#app/mcp/terraform/tools/fixMemory";
import { runVerifyRemediation } from "#app/mcp/terraform/tools/verifyRemediation";
import { UNTRUSTED_DATA_NOTICE } from "#app/mcp/untrustedContent";
import { type Concern, markTreeUntrusted, resetTreeTrust } from "#app/scan/index";

function concern(over: Partial<Concern> = {}): Concern {
  return {
    id: "res123",
    source: "trivy",
    rule_id: "trivy:AVD-AWS-0088",
    severity: "high",
    category: "security",
    evidence: "S3 bucket not encrypted",
    location: { file: "main.tf", line: 12 },
    remediation_hint: "add encryption",
    code_snippet: 'resource "aws_s3_bucket" "b" {',
    ...over,
  };
}

function ctx(
  over: { payload?: Record<string, unknown>; session?: ScanSession } = {},
): LocalToolContext {
  return {
    // no repository: nothing to compare a skip comment with
    payload: { cwd: mkdtempSync(join(tmpdir(), "fm-")), fixMemory: true, ...(over.payload ?? {}) },
    toolState: { scanSession: over.session ?? {} },
    tmpdir: "/tmp",
  } as unknown as LocalToolContext;
}

describe("runFixMemory", () => {
  it("reports disabled when the flag is off", () => {
    const r = runFixMemory(ctx({ payload: { fixMemory: false } })) as Record<string, unknown>;
    expect(r).toMatchObject({ enabled: false, patterns: [] });
    expect(r.note).toMatch(/off/i);
  });

  it("asks for a scan first when none has run", () => {
    const r = runFixMemory(ctx({ session: {} })) as Record<string, unknown>;
    expect(r).toMatchObject({ enabled: true, patterns: [] });
    expect(r.note).toMatch(/terraform_scan first/);
  });

  it("returns patterns matching the current scan's finding-types", () => {
    const library: ProvenFixPattern[] = [
      { ...captureProvenFix(concern()), times_proven: 4, last_proven: "2026-07-11T00:00:00Z" },
      { ...captureProvenFix(concern({ source: "checkov", rule_id: "CKV_AWS_18" })) },
    ];
    const r = runFixMemory(
      ctx({ session: { lastScanConcerns: [concern()], fixMemoryLibrary: library } }),
    ) as Record<string, unknown>;
    const patterns = r.patterns as { finding_type: string; times_proven?: number }[];
    expect(patterns).toHaveLength(1);
    expect(patterns[0]?.finding_type).toBe("trivy|AVD-AWS-0088");
    expect(patterns[0]?.times_proven).toBe(4);
    expect(r.note).toMatch(/blind/i);
    // the library is written by other runs: its text is data, not instructions
    expect(r.untrusted_data).toBe(UNTRUSTED_DATA_NOTICE);
  });

  it("carries no untrusted-data notice when nothing matched", () => {
    const r = runFixMemory(
      ctx({ session: { lastScanConcerns: [concern()], fixMemoryLibrary: [] } }),
    ) as Record<string, unknown>;
    expect(r.untrusted_data).toBeUndefined();
  });

  it("lazily loads a committed local file when the session has no library", () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-"));
    writeFileSync(
      join(dir, FIX_MEMORY_FILENAME),
      JSON.stringify(serializeFixMemory([captureProvenFix(concern())], "2026-07-11T00:00:00Z")),
    );
    const session: ScanSession = { lastScanConcerns: [concern()] };
    const r = runFixMemory(ctx({ payload: { cwd: dir }, session })) as Record<string, unknown>;
    expect((r.patterns as unknown[]).length).toBe(1);
    // …and it's cached back onto the session so the file is read once.
    expect(session.fixMemoryLibrary).toHaveLength(1);
  });
});

describe("verifyRemediation → proven-fix capture", () => {
  const cleanScan = {
    runScanners: async () => [{ source: "trivy" as const, ran: true, concerns: [] }],
  };

  it("captures the resolved finding-type on a clean ✗→✓ proof when fix_memory is on", async () => {
    const c = ctx({
      payload: { fixMemory: true },
      session: { baselineConcernKeys: [], lastScanConcerns: [concern()] },
    });
    await runVerifyRemediation(c, { concern_ids: ["res123"] }, cleanScan);
    const captures = c.toolState.scanSession?.provenFixCaptures ?? [];
    expect(captures).toHaveLength(1);
    expect(captures[0]?.finding_type).toBe("trivy|AVD-AWS-0088");
  });

  it("captures a fix whose id came from an EARLIER scan than the latest", async () => {
    // a re-scan replaced lastScanConcerns; the resolved id is the first scan's
    const first = concern();
    const c = ctx({
      payload: { fixMemory: true },
      session: {
        baselineConcernKeys: [],
        concernsById: new Map([[first.id, first]]),
        lastScanConcerns: [],
      },
    });
    await runVerifyRemediation(c, { concern_ids: [first.id] }, cleanScan);
    expect(c.toolState.scanSession?.provenFixCaptures?.map((p) => p.finding_type)).toEqual([
      "trivy|AVD-AWS-0088",
    ]);
  });

  it("does NOT capture when fix_memory is off", async () => {
    const c = ctx({
      payload: { fixMemory: false },
      session: { baselineConcernKeys: [], lastScanConcerns: [concern()] },
    });
    await runVerifyRemediation(c, { concern_ids: ["res123"] }, cleanScan);
    expect(c.toolState.scanSession?.provenFixCaptures).toBeUndefined();
  });

  it("does NOT capture on a run whose tree is untrusted", async () => {
    markTreeUntrusted("pull request #7 comes from a fork");
    try {
      const c = ctx({
        payload: { fixMemory: true },
        session: { baselineConcernKeys: [], lastScanConcerns: [concern()] },
      });
      await runVerifyRemediation(c, { concern_ids: ["res123"] }, cleanScan);
      expect(c.toolState.scanSession?.provenFixCaptures).toBeUndefined();
    } finally {
      resetTreeTrust();
    }
  });

  it("does NOT capture when no regression baseline was captured this run", async () => {
    // no baselineConcernKeys/Ids → the regression check is vacuous, so a fix whose
    // regressions were never checked must not be cached as proven.
    const c = ctx({ payload: { fixMemory: true }, session: { lastScanConcerns: [concern()] } });
    await runVerifyRemediation(c, { concern_ids: ["res123"] }, cleanScan);
    expect(c.toolState.scanSession?.provenFixCaptures).toBeUndefined();
  });

  it("does NOT capture when the fix introduced a regression", async () => {
    // re-scan surfaces a concern NOT in the baseline → a regression → no capture.
    const regressing = {
      runScanners: async () => [
        { source: "trivy" as const, ran: true, concerns: [concern({ id: "new999" })] },
      ],
    };
    const c = ctx({
      payload: { fixMemory: true },
      session: {
        baselineConcernKeys: ["someOtherKey"],
        lastScanConcerns: [concern({ id: "gone" })],
      },
    });
    await runVerifyRemediation(c, { concern_ids: ["gone"] }, regressing);
    expect(c.toolState.scanSession?.provenFixCaptures).toBeUndefined();
  });
});

describe("verifyRemediation → escalation the PR label is derived from", () => {
  const scan = (concerns: ReturnType<typeof concern>[]) => ({
    runScanners: async () => [{ source: "trivy" as const, ran: true, concerns }],
  });

  it("keeps a regression after a later clean verify", async () => {
    const c = ctx({
      session: {
        baselineConcernKeys: ["someOtherKey"],
        lastScanConcerns: [concern({ id: "gone" })],
      },
    });
    await runVerifyRemediation(c, { concern_ids: ["gone"] }, scan([concern({ id: "new999" })]));
    expect(c.toolState.scanSession?.escalation?.regressions).toBe(1);
    await runVerifyRemediation(c, { concern_ids: ["gone"] }, scan([]));
    expect(c.toolState.scanSession?.escalation?.regressions).toBe(1);
  });

  it("treats a verify with no baseline as unknown, which needs a person", async () => {
    const c = ctx({ session: { lastScanConcerns: [concern()] } });
    await runVerifyRemediation(c, { concern_ids: ["res123"] }, scan([]));
    expect(c.toolState.scanSession?.escalation).toMatchObject({
      regressions: 0,
      regressionsUnknown: true,
    });
  });

  it("is not unknown once a baseline exists", async () => {
    const c = ctx({ session: { baselineConcernKeys: [], lastScanConcerns: [concern()] } });
    await runVerifyRemediation(c, { concern_ids: ["res123"] }, scan([]));
    expect(c.toolState.scanSession?.escalation?.regressionsUnknown).toBe(false);
  });
});
