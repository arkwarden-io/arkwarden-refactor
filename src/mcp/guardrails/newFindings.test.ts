import { describe, expect, it } from "vitest";
import { gapsThatCount, unexcusedGaps } from "#app/mcp/guardrails/newFindings";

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

describe("the gaps the run's start excuses", () => {
  const old = "modules/old/main.tf was not read: parse error";

  it("excuses a gap that was there before and is elsewhere", () => {
    expect(unexcusedGaps([old], [old], ["live/main.tf", "main.tf"])).toEqual([]);
  });

  it("keeps a new gap", () => {
    expect(unexcusedGaps([old], [], ["live/main.tf"])).toEqual([old]);
  });

  it("keeps a gap that names a changed file or its directory", () => {
    expect(unexcusedGaps([old], [old], ["modules/old/main.tf"])).toEqual([old]);
    expect(unexcusedGaps([old], [old], ["modules/old/extra.tf"])).toEqual([old]);
  });

  it("keeps a gap whose list of files is cut short", () => {
    const cut = "4 files were not read (a.tf, b.tf and 2 more)";
    expect(unexcusedGaps([cut], [cut], ["main.tf"])).toEqual([cut]);
  });

  it("keeps a scanner that failed to run", () => {
    const failed = "checkov did not run: checkov timed out";
    expect(unexcusedGaps([failed], [failed], ["main.tf"])).toEqual([failed]);
  });
});
