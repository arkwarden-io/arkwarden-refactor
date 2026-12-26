import { describe, expect, it } from "vitest";
import { loosensUpperBound, upperBoundChange } from "#app/mcp/guardrails/versionCaps";

describe("loosensUpperBound", () => {
  it.each([
    ["a cap raised", "< 5.16.0", "< 5.20.0"],
    ["a cap turned into a pessimistic range", ">= 5.0, < 5.16.0", "~> 5.0"],
    ["a cap written as <=, turned into ~>", "<= 5.15.0", "~> 5.0"],
    ["the Import cap with a lower floor, turned into ~>", ">= 4.0, < 5.16.0", "~> 5.0"],
    ["a cap pinned to the version it excluded", "< 5.16.0", "5.16.0"],
    ["a cap pinned past it with =", "< 5.16.0", "= 5.17.1"],
    ["a cap replaced by a floor only", ">= 5.0, < 5.16.0", ">= 5.0"],
    ["a cap removed", "< 5.16.0", null],
    ["a cap replaced by an empty constraint", "< 5.16.0", ""],
    ["an inclusive cap raised by one patch", "<= 5.15.0", "<= 5.15.1"],
    ["< turned into <= at the same version", "< 5.16.0", "<= 5.16.0"],
    ["a minor cap reached by ~> on the major", ">= 5.1, < 5.10", "~> 5.1"],
    ["a module cap raised", "< 4.0", "< 5.0"],
    ["a four-segment cap raised", "< 5.16.0.1", "5.16.0.2"],
    ["a four-segment cap pinned past it", ">= 5.0, < 5.16.0.1", "= 5.16.0.1"],
    ["a three-segment cap reached by a four-segment pin", "< 5.16.0", "5.16.0.1"],
    ["a pessimistic four-segment range past the cap", "< 5.16.0.1", "~> 5.16.0.1"],
    ["a four-segment cap reached from the other side", "< 5.16.0.1", "5.16.0.1"],
    ["a pre-release cap pinned to the release", "<= 5.16.0-beta1", "5.16.0"],
    ["a pre-release cap raised to a later pre-release", "<= 5.16.0-beta1", "<= 5.16.0-beta2"],
    ["a cap replaced by something that cannot be read", "< 5.16.0", "whatever"],
    ["a cap replaced by a constraint with a malformed clause", ">= 5.0, < 5.16.0", ">= 5.0, ~~ 6"],
    ["a cap that cannot be read, then changed", "latest, < x", "~> 5.0"],
    ["a numbered pre-release cap raised past 9", "<= 5.16.0-rc.9", "<= 5.16.0-rc.10"],
    ["a numbered pre-release identifier raised to a word", "<= 5.16.0-1", "<= 5.16.0-alpha"],
    ["a pre-release cap raised by one more identifier", "<= 5.16.0-rc", "<= 5.16.0-rc.1"],
    ["the tighter of two caps dropped", "< 5.0, < 6.0", "< 6.0"],
    ["the tighter of two caps dropped, written last", "< 6.0, < 5.0", "< 6.0"],
  ])("%s", (_name, before, after) => {
    expect(loosensUpperBound(before, after)).toBe(true);
  });

  it.each([
    ["the same cap", "< 5.16.0", "< 5.16.0"],
    ["the same cap, spacing changed", ">= 4.0,<5.16.0", ">= 4.0, < 5.16.0"],
    ["a raised floor under the same cap", ">= 4.0, < 5.16.0", ">= 5.0, < 5.16.0"],
    ["a lower cap", "< 5.16.0", "< 5.10.0"],
    ["a pin under the cap", "< 5.16.0", "5.15.0"],
    ["a ~> under the cap", "< 5.16.0", "~> 5.15.0"],
    ["a cap made inclusive and lower", "< 5.16.0", "<= 5.15.9"],
    ["a four-segment pin under a three-segment cap", "< 5.16.0", "5.15.9.9"],
    ["a three-segment pin under a four-segment cap", "< 5.16.0.1", "5.16.0"],
    ["a four-segment cap lowered", "< 5.16.0.2", "< 5.16.0.1"],
    ["a missing segment read as zero", "< 5.16", "5.15.9"],
    ["a missing segment is the same as .0", "< 5.16", "< 5.16.0"],
    ["a pre-release below the cap", "< 5.16.0", "5.16.0-beta1"],
    ["a pre-release cap lowered", "<= 5.16.0", "<= 5.16.0-rc1"],
    ["an exact pin bumped (no cap involved)", "5.15.0", "5.16.0"],
    ["= pin bumped", "= 5.15.0", "= 5.16.0"],
    ["a pessimistic range bumped", "~> 5.0", "~> 5.1"],
    ["a floor-only constraint", ">= 5.0", ">= 5.1"],
    ["a constraint added where there was none", null, "~> 5.0"],
    ["an unreadable constraint that did not change", "latest, < x", "latest,  < x"],
    ["an unreadable constraint with no cap in it, replaced", "latest", "~> 5.0"],
    ["a numbered pre-release cap lowered from 10", "<= 5.16.0-rc.10", "<= 5.16.0-rc.9"],
    ["a word pre-release identifier lowered to a number", "<= 5.16.0-alpha", "<= 5.16.0-1"],
    ["a pre-release cap with an identifier removed", "<= 5.16.0-rc.1", "<= 5.16.0-rc"],
    ["a ~> with a minor under a major cap", "< 6.0", "~> 5.1"],
  ])("does not flag %s", (_name, before, after) => {
    expect(loosensUpperBound(before, after)).toBe(false);
  });

  it("says when a constraint could not be read, and when it was loosened", () => {
    expect(upperBoundChange("< 5.16.0", "whatever")).toBe("unreadable");
    expect(upperBoundChange("latest, < x", "~> 5.0")).toBe("unreadable");
    expect(upperBoundChange("< 5.16.0", "5.16.0")).toBe("loosened");
    expect(upperBoundChange("< 5.16.0", null)).toBe("loosened");
    expect(upperBoundChange("< 5.16.0", "< 5.16.0")).toBeNull();
    expect(upperBoundChange("latest, < x", "latest,  < x")).toBeNull();
  });
});
