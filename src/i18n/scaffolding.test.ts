import { describe, expect, it } from "vitest";
import { chromeStrings, dashboardStrings } from "#app/i18n/scaffolding";
import type { UserFacingLanguage } from "#app/utils/payload";

const LANGS: UserFacingLanguage[] = ["en", "de", "es", "pl", "ro"];

describe("dashboardStrings", () => {
  it("returns a complete, non-empty pack for every supported language", () => {
    for (const lang of LANGS) {
      const t = dashboardStrings(lang);
      for (const value of Object.values(t)) {
        expect(value.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("keeps the product/command glossary verbatim in every language", () => {
    for (const lang of LANGS) {
      const t = dashboardStrings(lang);
      // Infraweaver + @infraweaver fix are never translated (the A.3 glossary rule).
      expect(t.maintainedBy).toContain("Infraweaver");
      expect(t.openOnDemand).toContain("`@infraweaver fix …`");
      expect(t.openOnDemand).toContain("Remediate");
    }
  });

  it("falls back to English for an unknown / undefined language", () => {
    expect(dashboardStrings(undefined)).toEqual(dashboardStrings("en"));
    // an off-list code can reach here from a version-skewed payload.
    expect(dashboardStrings("xx" as UserFacingLanguage)).toEqual(
      dashboardStrings("en"),
    );
  });

  it("localizes the English source (a non-English pack actually differs)", () => {
    expect(dashboardStrings("de").openPrs).not.toBe(
      dashboardStrings("en").openPrs,
    );
  });
});

describe("chromeStrings", () => {
  it("returns a complete, non-empty pack for every supported language", () => {
    for (const lang of LANGS) {
      for (const value of Object.values(chromeStrings(lang))) {
        expect(value.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("falls back to English for an unknown / undefined language", () => {
    expect(chromeStrings(undefined)).toEqual(chromeStrings("en"));
    expect(chromeStrings("xx" as UserFacingLanguage)).toEqual(
      chromeStrings("en"),
    );
  });

  it("localizes the footer verb and link labels away from English", () => {
    expect(chromeStrings("de").using).not.toBe(chromeStrings("en").using);
    expect(chromeStrings("es").implementPlan).not.toBe(
      chromeStrings("en").implementPlan,
    );
  });
});
