import { describe, expect, it } from "vitest";
import { initUpgradeFor } from "#app/mcp/terraform/initUpgrade";

describe("initUpgradeFor", () => {
  const ctx = (selectedMode?: string, mode?: string) => ({
    toolState: selectedMode === undefined ? {} : { selectedMode },
    payload: mode === undefined ? {} : { mode },
  });

  it("is on for the selected or the pinned UpdateDependencies mode only", () => {
    expect(initUpgradeFor(ctx("UpdateDependencies"))).toBe(true);
    expect(initUpgradeFor(ctx(undefined, "UpdateDependencies"))).toBe(true);
    for (const mode of ["Remediate", "Refactor", "ModernizeDeprecated", "TerraformCodeReview"]) {
      expect(initUpgradeFor(ctx(mode))).toBe(false);
    }
    expect(initUpgradeFor(ctx())).toBe(false);
  });
});
