import { describe, expect, it } from "vitest";
import { driftDetectMode } from "./drift-detect.ts";

describe("DriftDetect", () => {
  const mode = driftDetectMode((tool) => tool);
  const prompt = mode.prompt ?? "";

  it("stays read-only and opens no pull request", () => {
    expect(mode.nonCommitting).toBe(true);
    expect(prompt).toContain("never modify `*.tf`/`*.tfvars`, never push, never open a PR");
  });

  it("points a repo of arkwarden-import roots to the tool that fixes drift, after its zero-change proof", () => {
    expect(prompt).toContain("arkwarden-import");
    expect(prompt).toContain("`drift: accept`");
    expect(prompt).toContain("shows no change to what it wrote");
    expect(prompt).toContain("never merges");
  });
});
