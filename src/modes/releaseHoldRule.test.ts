import { describe, expect, it } from "vitest";
import { modernizeDeprecatedMode } from "#app/modes/modernize-deprecated";
import { RELEASE_HOLD_RULE } from "#app/modes/releaseHoldRule";
import { remediateMode } from "#app/modes/remediate";
import { updateDependenciesMode } from "#app/modes/update-dependencies";

const t = (name: string) => `tool:${name}`;

describe("the release hold rule in version-proposing modes", () => {
  it("states the hold, the skipped-release duty and the no-memory rule", () => {
    expect(RELEASE_HOLD_RULE).toMatch(/5 December 2026/);
    expect(RELEASE_HOLD_RULE).toMatch(/skipped_releases/);
    expect(RELEASE_HOLD_RULE).toMatch(/pinned_to_held_release/);
    expect(RELEASE_HOLD_RULE).toMatch(/from memory/);
    expect(RELEASE_HOLD_RULE).toMatch(/PR body/);
  });

  it.each([
    ["UpdateDependencies", updateDependenciesMode(t).prompt],
    ["Remediate", remediateMode(t).prompt],
    ["ModernizeDeprecated", modernizeDeprecatedMode(t).prompt],
  ])("%s carries it", (_name, prompt) => {
    expect(prompt).toContain(RELEASE_HOLD_RULE);
  });
});
