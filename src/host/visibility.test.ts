// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import {
  countsOnlyNote,
  parseVisibility,
  type RepositoryVisibility,
  showsFindingDetails,
} from "#app/host/visibility";

describe("showsFindingDetails", () => {
  it.each<[RepositoryVisibility | undefined, boolean]>([
    ["public", false],
    [undefined, false],
    ["private", true],
    ["internal", true],
  ])("with details: auto, a %s repository names findings: %s", (visibility, shown) => {
    expect(showsFindingDetails(visibility, "auto")).toBe(shown);
  });

  it.each<RepositoryVisibility | undefined>(["public", undefined, "private", "internal"])(
    "with details: counts, a %s repository names no finding",
    (visibility) => {
      expect(showsFindingDetails(visibility, "counts")).toBe(false);
    },
  );

  it.each<RepositoryVisibility | undefined>(["public", undefined, "private", "internal"])(
    "with details: full, a %s repository names findings",
    (visibility) => {
      expect(showsFindingDetails(visibility, "full")).toBe(true);
    },
  );
});

describe("parseVisibility", () => {
  it("reads the three words and nothing else", () => {
    expect(parseVisibility("internal")).toBe("internal");
    for (const other of ["Public", "", "organization", null, undefined, true, 1]) {
      expect(parseVisibility(other)).toBeUndefined();
    }
  });
});

describe("countsOnlyNote", () => {
  it("names the way to get the detail on each surface", () => {
    expect(countsOnlyNote("input")).toContain("`details: full`");
    expect(countsOnlyNote("flag")).toContain("`--details full`");
  });

  it("names both reasons a run counts, so it reads true for auto and for counts", () => {
    expect(countsOnlyNote("input")).toMatch(/public.*`details: counts`/);
    expect(countsOnlyNote("flag")).toMatch(/public.*`--details counts`/);
  });
});
