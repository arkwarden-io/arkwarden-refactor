import { WIRE_LIMITS } from "@arkwarden/report-contract/limits";
import { describe, expect, it, vi } from "vitest";
import type { ScanSession } from "#app/mcp/terraform/scanSession";
import type { Concern } from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import { buildReportBody, buildReviewReportBody } from "#app/utils/cloud/cloudReport";

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

function concern(i: number, source: Concern["source"]): Concern {
  return {
    id: `id${i}`,
    source,
    rule_id: `${source}:R`,
    severity: "high",
    category: "security",
    evidence: "e",
    location: { file: "main.tf", line: i + 1 },
    remediation_hint: "h",
  };
}

const FED: NonNullable<ScanSession["cloudFindings"]> = {
  refs: new Map(),
  unmanaged: [],
  passes: [],
  complete: true,
};

const sent = (session: Partial<ScanSession>) =>
  buildReportBody({ scanSession: { lastScanConcerns: [], ...session } } as unknown as ToolState)
    .run;

describe("run.incomplete_sources", () => {
  it("is absent when the scan's coverage is not known", () => {
    expect(sent({ cloudFindings: FED })).not.toHaveProperty("incomplete_sources");
  });

  it("is empty when every source was read in full and the cloud feed was ingested", () => {
    expect(sent({ lastScanIncomplete: [], cloudFindings: FED }).incomplete_sources).toEqual([]);
  });

  it("names the sources the scan did not read in full", () => {
    expect(
      sent({ lastScanIncomplete: ["checkov", "trivy"], cloudFindings: FED }).incomplete_sources,
    ).toEqual(["checkov", "trivy"]);
  });

  it("names reviewer when no cloud feed was ingested", () => {
    expect(sent({ lastScanIncomplete: [] }).incomplete_sources).toEqual(["reviewer"]);
  });

  it("names reviewer when the ingested feed was not complete", () => {
    expect(
      sent({ lastScanIncomplete: [], cloudFindings: { ...FED, complete: false } })
        .incomplete_sources,
    ).toEqual(["reviewer"]);
  });

  it("names the sources whose findings the wire cap cut", () => {
    const many = Array.from({ length: WIRE_LIMITS.findings }, (_, i) => concern(i, "trivy"));
    const run = sent({
      lastScanConcerns: [...many, concern(WIRE_LIMITS.findings, "checkov")],
      lastScanIncomplete: [],
      cloudFindings: FED,
    });
    expect(run.incomplete_sources).toEqual(["checkov"]);
  });

  it("is absent from a review report, which replaces no findings", () => {
    const body = buildReviewReportBody({} as never);
    expect(body.run).not.toHaveProperty("incomplete_sources");
  });
});
