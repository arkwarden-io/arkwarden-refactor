import { describe, expect, it } from "vitest";
import {
  concernMarker,
  readConcernMarker,
  stripConcernMarkers,
  withConcernMarker,
} from "#app/utils/github/concernMarker";

describe("concernMarker", () => {
  it("lists the ids sorted and de-duplicated", () => {
    expect(concernMarker(["bbb222", "aaa111", "bbb222"])).toBe(
      "<!-- arkwarden:concerns=aaa111,bbb222 -->",
    );
  });

  it("keeps only lowercase-hex ids", () => {
    expect(concernMarker(["abc123", "ABC123", "abc-1", "x --> y", ""])).toBe(
      "<!-- arkwarden:concerns=abc123 -->",
    );
  });

  it("is empty when no id is left", () => {
    expect(concernMarker([])).toBe("");
    expect(concernMarker(["not-an-id"])).toBe("");
  });
});

describe("stripConcernMarkers", () => {
  it("removes every marker, whatever its spacing or case", () => {
    const body =
      "a<!-- arkwarden:concerns=111 -->b<!--ARKWARDEN:CONCERNS = 222-->c<!--arkwarden:concerns=333-->";
    expect(stripConcernMarkers(body)).toBe("abc");
  });

  it("removes an unterminated marker through the end", () => {
    expect(stripConcernMarkers("keep\n<!-- arkwarden:concerns=dead\nrest")).toBe("keep\n");
  });

  it("leaves other comments alone", () => {
    const body = "x <!-- ARKWARDEN_DIVIDER_DO_NOT_REMOVE_PLZ --> y";
    expect(stripConcernMarkers(body)).toBe(body);
  });
});

describe("readConcernMarker", () => {
  it("reads the last well-formed marker's valid ids", () => {
    expect(
      readConcernMarker(
        "<!-- arkwarden:concerns=111 -->\n<!-- arkwarden:concerns=ccc,aaa,zz,aaa -->",
      ),
    ).toEqual(["aaa", "ccc"]);
  });

  it("is empty without a marker", () => {
    expect(readConcernMarker("plain body")).toEqual([]);
  });
});

describe("withConcernMarker", () => {
  it("replaces any marker in the body with the one for the ids, last", () => {
    const out = withConcernMarker("<!-- arkwarden:concerns=ffff -->\nbody\n\n", ["b2", "a1"]);
    expect(out).toBe("\nbody\n<!-- arkwarden:concerns=a1,b2 -->");
  });

  it("writes no marker for an empty set and still strips a forged one", () => {
    expect(withConcernMarker("body <!-- arkwarden:concerns=ffff -->", [])).toBe("body ");
  });
});
