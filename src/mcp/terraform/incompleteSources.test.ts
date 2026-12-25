import { describe, expect, it } from "vitest";
import { incompleteSources } from "#app/mcp/terraform/incompleteSources";
import {
  type IacLanguage,
  resolveLanguageScope,
  type ScannerOutcome,
  SEVERITY_RANK,
} from "#app/scan/index";

const ran = (source: "checkov" | "trivy", file?: string) =>
  ({
    source,
    ran: true,
    concerns: file ? [{ severity: "high", location: { file, line: 1 } }] : [],
  }) as unknown as ScannerOutcome;

const of = (detected: IacLanguage[], raw: string, outcomes = [ran("checkov"), ran("trivy")]) =>
  incompleteSources({
    outcomes,
    cwd: import.meta.dirname,
    minRank: SEVERITY_RANK.low,
    languages: resolveLanguageScope(raw, {
      detected,
      fileCounts: {},
      truncated: false,
    }),
    keeps: (c) => c.location.file.endsWith(".tf"),
  });

describe("incompleteSources", () => {
  it("names nothing for a tree read in full", () => {
    expect(of(["terraform"], "terraform")).toEqual([]);
    expect(of(["terraform", "kubernetes"], "auto")).toEqual([]);
  });

  it("names the scanners that read a language the scan left out", () => {
    expect(of(["terraform", "kubernetes"], "terraform")).toEqual(["checkov", "trivy"]);
    expect(of(["terraform", "bicep"], "terraform")).toEqual(["checkov"]);
    expect(of(["terraform", "pulumi"], "terraform")).toEqual([]);
  });

  it("names a scanner whose finding the reported set drops", () => {
    const outcomes = [ran("checkov", "main.tf"), ran("trivy", "main.tf.json")];
    expect(of(["terraform"], "terraform", outcomes)).toEqual(["trivy"]);
  });
});
