import { describe, expect, it } from "vitest";
import { BUILTIN_MODE_NAMES } from "#app/modes/index";
import {
  annotatesGateFindings,
  findingsPresentationOf,
  TIDY_MODES,
} from "#app/utils/run/findingsPresentation";

describe("TIDY_MODES", () => {
  it("names only built-in modes, in their canonical casing", () => {
    for (const mode of TIDY_MODES) expect(BUILTIN_MODE_NAMES).toContain(mode);
  });

  it("is exactly the four modes that tidy a tree rather than fix or review it", () => {
    expect([...TIDY_MODES].sort()).toEqual([
      "CostOptimization",
      "ModernizeDeprecated",
      "Refactor",
      "UpdateDependencies",
    ]);
  });
});

describe("annotatesGateFindings", () => {
  const nonTidy = BUILTIN_MODE_NAMES.filter((m) => !TIDY_MODES.has(m));

  it("auto: a tidy mode annotates no backlog, only what a base comparison judged introduced", () => {
    for (const mode of TIDY_MODES) {
      expect(annotatesGateFindings({ mode }, false)).toBe(false);
      expect(annotatesGateFindings({ mode, showFindings: "auto" }, false)).toBe(false);
      expect(annotatesGateFindings({ mode, showFindings: "auto" }, true)).toBe(true);
    }
  });

  it("auto: every other mode, and an unpinned run that chose none, annotates as before", () => {
    for (const mode of [...nonTidy, undefined]) {
      expect(annotatesGateFindings({ mode }, false)).toBe(true);
      expect(annotatesGateFindings({ mode }, true)).toBe(true);
    }
  });

  it("always annotates in every mode", () => {
    for (const mode of BUILTIN_MODE_NAMES) {
      expect(annotatesGateFindings({ mode, showFindings: "always" }, false)).toBe(true);
    }
  });

  it("never annotates in any mode", () => {
    for (const mode of [...BUILTIN_MODE_NAMES, undefined]) {
      expect(annotatesGateFindings({ mode, showFindings: "never" }, false)).toBe(false);
      expect(annotatesGateFindings({ mode, showFindings: "never" }, true)).toBe(false);
    }
  });
});

describe("findingsPresentationOf", () => {
  it("takes the pinned mode over the one the agent selected", () => {
    expect(
      findingsPresentationOf(
        { mode: "Assess", showFindings: "never" },
        { selectedMode: "Refactor" },
      ),
    ).toEqual({ mode: "Assess", showFindings: "never" });
  });

  it("falls back to the mode the agent selected when none is pinned", () => {
    expect(findingsPresentationOf({}, { selectedMode: "Refactor" })).toEqual({
      mode: "Refactor",
      showFindings: undefined,
    });
  });
});
