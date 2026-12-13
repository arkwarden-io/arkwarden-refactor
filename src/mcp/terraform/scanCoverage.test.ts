import { describe, expect, it } from "vitest";
import {
  coverageGaps,
  PLAN_NAMES_UNPLACED_COUNTED,
  ranSet,
  unverifiableSources,
} from "#app/mcp/terraform/scanCoverage";
import type { ScannerOutcome } from "#app/mcp/terraform/types";

const ran = (source: ScannerOutcome["source"], extra: Partial<ScannerOutcome> = {}) =>
  ({ source, ran: true, concerns: [], ...extra }) as ScannerOutcome;
const notRun = (source: ScannerOutcome["source"], extra: Partial<ScannerOutcome> = {}) =>
  ({ source, ran: false, skipped_reason: "boom", concerns: [], ...extra }) as ScannerOutcome;

describe("coverageGaps", () => {
  it("is empty when every scanner ran", () => {
    expect(coverageGaps([ran("trivy"), ran("checkov")])).toEqual([]);
  });

  it("names an enabled scanner that did not run, with why", () => {
    expect(coverageGaps([ran("checkov"), notRun("trivy")])).toEqual(["trivy did not run: boom"]);
  });

  it("ignores a scanner the run turned off", () => {
    expect(coverageGaps([notRun("tflint", { disabled: true })])).toEqual([]);
  });

  it("names validate roots that could not be parsed", () => {
    expect(coverageGaps([ran("terraform-validate", { unvalidated: 2 })])).toEqual([
      "terraform-validate could not validate 2 root module(s)",
    ]);
  });

  it("names a root whose init failed", () => {
    const gaps = coverageGaps(
      [ran("terraform-validate")],
      [{ root: "infra/app", error: "no releases" }],
    );
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toContain("infra/app");
  });
});

describe("a scanner that could not read part of the tree", () => {
  const withReadErrors = ran("tflint", {
    partial: [{ check: "scanner-read-errors", reason: "reported 1 error(s): plugin missing" }],
  });

  it("is a coverage gap, and unverifiable", () => {
    expect(coverageGaps([withReadErrors])).toEqual(["tflint reported 1 error(s): plugin missing"]);
    expect(unverifiableSources([withReadErrors]).get("tflint")).toContain("plugin missing");
  });

  it("is not made one by the native pack's own partial coverage", () => {
    const native = ran("native" as ScannerOutcome["source"], {
      partial: [{ check: "schema-backed-rules", reason: "no provider schema" }],
    });
    expect(coverageGaps([native])).toEqual([]);
  });
});

describe("planned names that could not be placed in source", () => {
  const unplaced = ran("native" as ScannerOutcome["source"], {
    partial: [
      { check: "plan-names-unplaced", reason: "the supplied plan gives 1 resource a bad name" },
    ],
  });

  it("is a coverage gap, and the native source cannot vouch for a finding that is absent", () => {
    expect(coverageGaps([unplaced])).toEqual([
      "native the supplied plan gives 1 resource a bad name",
    ]);
    expect(unverifiableSources([unplaced]).get("native")).toContain("bad name");
  });

  it("names no resource when the surface counts findings", () => {
    expect(coverageGaps([unplaced], [], { countsOnly: true })).toEqual([
      `native ${PLAN_NAMES_UNPLACED_COUNTED}`,
    ]);
    expect(coverageGaps([ran("checkov"), notRun("trivy")], [], { countsOnly: true })).toEqual([
      "trivy did not run: boom",
    ]);
  });
});

describe("unverifiableSources", () => {
  it("maps a scanner that did not run, and a validate that was partial, to a reason", () => {
    const map = unverifiableSources([
      notRun("trivy"),
      ran("terraform-validate", { unvalidated: 1 }),
      ran("checkov"),
    ]);
    expect([...map.keys()].sort()).toEqual(["terraform-validate", "trivy"]);
    expect(map.get("trivy")).toBe("boom");
  });

  it("marks terraform-validate unverifiable when an init failed", () => {
    const map = unverifiableSources([ran("terraform-validate")], [{ root: ".", error: "e" }]);
    expect(map.has("terraform-validate")).toBe(true);
  });
});

describe("ranSet", () => {
  it("is order independent and ignores scanners that did not run", () => {
    expect(ranSet([ran("trivy"), notRun("checkov"), ran("tflint")])).toBe(
      ranSet([ran("tflint"), ran("trivy")]),
    );
  });
});
