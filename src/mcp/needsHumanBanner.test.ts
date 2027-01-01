import { describe, expect, it } from "vitest";
import { NEEDS_HUMAN_BANNER, withNeedsHumanBanner } from "#app/mcp/needsHumanBanner";

describe("the caution banner of a pull request that needs a person", () => {
  it("goes on top of a body that has none, once", () => {
    const once = withNeedsHumanBanner("> [!NOTE]\n> clean", ["needs-human"]);
    expect(once).toBe(`${NEEDS_HUMAN_BANNER}\n\n> [!NOTE]\n> clean`);
    expect(withNeedsHumanBanner(once, ["needs-human"])).toBe(once);
  });

  it("leaves the caution banner the body already has", () => {
    const body = "> [!CAUTION]\n> The plan replaces a database.";
    expect(withNeedsHumanBanner(body, ["needs-human"])).toBe(body);
  });

  it("is not added when no label requires a person", () => {
    expect(withNeedsHumanBanner("x", [])).toBe("x");
    expect(withNeedsHumanBanner("x", ["proposed-unproven"])).toBe("x");
  });
});
