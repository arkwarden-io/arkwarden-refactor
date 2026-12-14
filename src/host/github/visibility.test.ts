// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { resolveRepositoryVisibility, visibilityFromEvent } from "#app/host/github/visibility";

describe("visibilityFromEvent", () => {
  it("prefers repository.visibility, then repository.private", () => {
    expect(visibilityFromEvent({ repository: { visibility: "internal", private: true } })).toBe(
      "internal",
    );
    expect(visibilityFromEvent({ repository: { private: true } })).toBe("private");
    expect(visibilityFromEvent({ repository: { private: false } })).toBe("public");
  });

  it("is unknown when the event does not say", () => {
    for (const raw of [null, "x", {}, { repository: null }, { repository: { visibility: "x" } }]) {
      expect(visibilityFromEvent(raw)).toBeUndefined();
    }
  });
});

describe("resolveRepositoryVisibility", () => {
  const event = (body: unknown) => () => JSON.stringify(body);

  it("takes the event's word first", () => {
    expect(
      resolveRepositoryVisibility({
        eventPath: "/e.json",
        readFile: event({ repository: { visibility: "public" } }),
        repository: { private: true },
      }),
    ).toBe("public");
  });

  it("falls back to the repository the run read when the event does not say (a schedule)", () => {
    expect(
      resolveRepositoryVisibility({
        eventPath: "/e.json",
        readFile: event({ schedule: "0 0 * * *" }),
        repository: { private: true, visibility: "internal" },
      }),
    ).toBe("internal");
    expect(
      resolveRepositoryVisibility({
        eventPath: "/e.json",
        readFile: () => "not json",
        repository: { private: true },
      }),
    ).toBe("private");
  });

  it("is unknown when neither says", () => {
    expect(resolveRepositoryVisibility({ eventPath: undefined, repository: undefined })).toBe(
      undefined,
    );
  });
});
