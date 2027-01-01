import { describe, expect, it } from "vitest";
import { gapsThatCount } from "#app/mcp/guardrails/newFindings";

const gapsOf = (gaps: string[]) => gapsThatCount({ coverage: { gaps, counted: gaps } });

describe("the scan gaps that count against a change", () => {
  it("leaves out a scanner that is not installed, and the secret scan", () => {
    expect(
      gapsOf([
        "trivy did not run: trivy not installed",
        "checkov did not run: checkov not installed",
        "betterleaks did not run: no base commit to scan from",
      ]),
    ).toEqual([]);
    expect(gapsThatCount(undefined)).toEqual([]);
  });

  it("keeps a scanner that failed and a file that was not read", () => {
    const gaps = ["trivy did not run: trivy timed out", "main.tf was not read: parse error"];
    expect(gapsOf(gaps)).toEqual(gaps);
  });
});
