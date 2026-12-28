import { describe, expect, it } from "vitest";
import { buildMode } from "#app/modes/build";
import { costOptimizationMode } from "#app/modes/cost-optimization";
import { RECOVERY_RULE } from "#app/modes/recoveryRule";
import { remediateMode } from "#app/modes/remediate";
import { remediateAndRefactorMode } from "#app/modes/remediate-and-refactor";

const t = (name: string) => `tool:${name}`;

describe("the recovery rule in modes that write data stores", () => {
  it("forbids weakening, inventing an objective, choosing a region and claiming recovery", () => {
    expect(RECOVERY_RULE).toMatch(/Never weaken one/);
    expect(RECOVERY_RULE).toMatch(/Never invent a recovery objective/);
    expect(RECOVERY_RULE).toMatch(/Never choose the region/);
    expect(RECOVERY_RULE).toMatch(/never "this is recoverable"/);
    expect(RECOVERY_RULE).toMatch(/final_snapshot_identifier/);
  });

  it.each([
    ["Remediate", remediateMode(t).prompt],
    ["RemediateAndRefactor", remediateAndRefactorMode(t).prompt],
    ["CostOptimization", costOptimizationMode(t).prompt],
    ["Build", buildMode(t).prompt],
  ])("%s carries it once", (_name, prompt) => {
    expect(prompt?.split(RECOVERY_RULE)).toHaveLength(2);
  });
});
