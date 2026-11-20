import { describe, expect, it } from "vitest";
import { scaffoldingStrings } from "#app/i18n/scaffolding";
import type { UserFacingLanguage } from "#app/utils/config/payload";

const LANGS: UserFacingLanguage[] = ["en", "de", "es", "pl", "ro"];

describe("scaffoldingStrings", () => {
  it("returns a complete, non-empty pack for every supported language", () => {
    const keys = Object.keys(scaffoldingStrings("en")).sort();
    for (const lang of LANGS) {
      const t = scaffoldingStrings(lang);
      expect(Object.keys(t).sort()).toEqual(keys);
      for (const value of Object.values(t)) {
        expect(value.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("keeps the product/command glossary verbatim in every language", () => {
    for (const lang of LANGS) {
      const t = scaffoldingStrings(lang);
      // Infraweaver + @infraweaver fix are never translated (the A.3 glossary rule).
      expect(t.maintainedBy).toContain("Infraweaver");
      expect(t.openOnDemand).toContain("`@infraweaver fix …`");
      expect(t.openOnDemand).toContain("Remediate");
    }
  });

  it("falls back to English for an unknown / undefined language", () => {
    expect(scaffoldingStrings(undefined)).toEqual(scaffoldingStrings("en"));
    // an off-list code can reach here from a version-skewed payload.
    expect(scaffoldingStrings("xx" as UserFacingLanguage)).toEqual(scaffoldingStrings("en"));
  });

  it("localizes the English source (a non-English pack actually differs)", () => {
    expect(scaffoldingStrings("de").openPrs).not.toBe(scaffoldingStrings("en").openPrs);
  });

  it("localizes the footer verb and link labels away from English", () => {
    expect(scaffoldingStrings("de").using).not.toBe(scaffoldingStrings("en").using);
    expect(scaffoldingStrings("es").implementPlan).not.toBe(scaffoldingStrings("en").implementPlan);
  });
});
