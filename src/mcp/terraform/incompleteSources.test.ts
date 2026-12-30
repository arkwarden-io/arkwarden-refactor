import { describe, expect, it } from "vitest";
import { incompleteSources } from "#app/mcp/terraform/incompleteSources";
import { type IacLanguage, resolveLanguageScope, type ScannerOutcome } from "#app/scan/index";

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

  it("does not name a scanner for findings below a severity threshold", () => {
    // the Cloud keeps every stored finding of a named source, so a fixed one would never clear
    const medium = {
      source: "checkov",
      ran: true,
      concerns: [{ severity: "medium", location: { file: "main.tf", line: 1 } }],
    } as unknown as ScannerOutcome;
    const named = incompleteSources({
      outcomes: [medium],
      cwd: import.meta.dirname,
      languages: resolveLanguageScope("terraform", {
        detected: ["terraform"],
        fileCounts: {},
        truncated: false,
      }),
      // a floor the caller might still pass must change nothing
      ...{ minRank: 3 },
    });
    expect(named).toEqual([]);
  });

  it("does not name a scanner that was turned off", () => {
    const off = (source: string) =>
      ({ source, ran: false, disabled: true, concerns: [] }) as unknown as ScannerOutcome;
    expect(of(["terraform"], "terraform", [off("checkov"), off("tflint"), ran("trivy")])).toEqual(
      [],
    );
    // nor through a language the scan left out
    expect(of(["terraform", "kubernetes"], "terraform", [off("checkov"), ran("trivy")])).toEqual([
      "trivy",
    ]);
  });

  it("names a scanner that did not run for another reason", () => {
    const failed = { source: "checkov", ran: false, concerns: [] } as unknown as ScannerOutcome;
    expect(of(["terraform"], "terraform", [failed, ran("trivy")])).toEqual(["checkov"]);
  });

  it("names a scanner whose finding the reported set drops", () => {
    const outcomes = [ran("checkov", "main.tf"), ran("trivy", "main.tf.json")];
    expect(of(["terraform"], "terraform", outcomes)).toEqual(["trivy"]);
  });
});
