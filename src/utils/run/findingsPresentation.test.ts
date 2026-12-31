import { describe, expect, it } from "vitest";
import { BUILTIN_MODE_NAMES } from "#app/modes/index";
import {
  annotatesGateFindings,
  findingsPresentationOf,
  scanWasNotSetUp,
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

  it("carries the inputs that ask for a complete scan", () => {
    expect(
      findingsPresentationOf(
        { mode: "Refactor", blockOnInconclusive: true, refactorSource: "third-party" },
        {},
      ),
    ).toEqual({ mode: "Refactor", blockOnInconclusive: true, refactorSource: "third-party" });
  });

  it("falls back to the mode the agent selected when none is pinned", () => {
    expect(findingsPresentationOf({}, { selectedMode: "Refactor" })).toEqual({
      mode: "Refactor",
      showFindings: undefined,
    });
  });
});

describe("scanWasNotSetUp", () => {
  const TRIVY = "trivy did not run: trivy not installed";
  const CHECKOV = "checkov did not run: checkov not installed";
  const TFLINT = "tflint did not run: tflint not installed";

  it("holds in every tidy mode when neither Trivy nor Checkov is installed", () => {
    for (const mode of TIDY_MODES) {
      expect(scanWasNotSetUp({ mode }, [TRIVY, CHECKOV])).toBe(true);
      expect(scanWasNotSetUp({ mode }, [TFLINT, TRIVY, CHECKOV])).toBe(true);
    }
  });

  it("does not hold in a mode that finds, fixes or reviews, or when no mode is known", () => {
    for (const mode of [...BUILTIN_MODE_NAMES.filter((m) => !TIDY_MODES.has(m)), undefined]) {
      expect(scanWasNotSetUp({ mode }, [TRIVY, CHECKOV])).toBe(false);
    }
  });

  it("does not hold when one of the two is installed, or nothing is missing", () => {
    for (const gaps of [[TRIVY], [CHECKOV], [TFLINT], []]) {
      expect(scanWasNotSetUp({ mode: "Refactor" }, gaps)).toBe(false);
    }
  });

  it("does not hold beside any other gap", () => {
    for (const other of [
      "terraform-validate did not run: terraform (or tofu) not installed",
      "terraform init failed in ., so its validate result is shallow: no network",
      "trivy did not run: timed out",
      "the org's Cloud policy (required controls, approved rules) was not applied to this run",
    ]) {
      expect(scanWasNotSetUp({ mode: "Refactor" }, [TRIVY, CHECKOV, other])).toBe(false);
    }
  });

  it("does not hold when an input asks for what only a scan can answer", () => {
    const gaps = [TRIVY, CHECKOV];
    expect(scanWasNotSetUp({ mode: "Refactor", blockOnInconclusive: true }, gaps)).toBe(false);
    expect(scanWasNotSetUp({ mode: "Refactor", refactorSource: "third-party" }, gaps)).toBe(false);
    expect(scanWasNotSetUp({ mode: "Refactor", refactorSource: "auto" }, gaps)).toBe(true);
  });
});
