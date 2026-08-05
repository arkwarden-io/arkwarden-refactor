import { encode } from "@toon-format/toon";
import { describe, expect, it } from "vitest";
import { toonEncode, toWellFormedDeep } from "#app/utils/toon";

// The bug this module exists for: `@toon-format/toon` 4.1.0 throws on unpaired
// surrogates, and everything infraweaver encodes is attacker-influenced (PR
// titles, scanner output, file content). See src/utils/toon.ts.
describe("toonEncode — unpaired surrogates", () => {
  it("upstream `encode` really does throw, which is why this wrapper exists", () => {
    // Guards the premise, not our code. If a future toon release stops
    // throwing, this fails and the wrapper can be reconsidered — better than
    // carrying a defence nobody can date.
    expect(() => encode({ title: "pwn \ud800 x" })).toThrow(
      /unpaired surrogate/i,
    );
  });

  it("encodes a lone high surrogate instead of aborting the run", () => {
    expect(toonEncode({ title: "pwn \ud800 x" })).toBe("title: pwn � x");
  });

  it("encodes a lone low surrogate", () => {
    expect(toonEncode({ title: "pwn \udc00 x" })).toBe("title: pwn � x");
  });

  it("sanitizes object KEYS, which toon rejects separately from values", () => {
    // Quoted, because U+FFFD is not a bare-key character — toon's own choice,
    // and the round-trip stays valid.
    expect(toonEncode({ "k\ud800": 1 })).toBe('"k�": 1');
  });

  it("reaches surrogates nested in arrays and objects", () => {
    expect(toonEncode({ outer: { list: ["a\udc00b"] } })).toContain("a�b");
  });

  it("leaves valid astral characters intact — this must not mangle emoji or CJK", () => {
    expect(toonEncode({ title: "ok 😀 漢" })).toBe("title: ok 😀 漢");
  });
});

describe("toWellFormedDeep", () => {
  it("does not invoke the prototype setter for a __proto__ key", () => {
    const polluted = toWellFormedDeep(
      JSON.parse('{"__proto__": {"polluted": true}}'),
    );
    expect(Object.getPrototypeOf(polluted)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("passes non-plain objects through so toJSON carriers keep their encoding", () => {
    const date = new Date("2026-07-28T00:00:00.000Z");
    expect(toWellFormedDeep({ at: date }).at).toBe(date);
  });

  it("leaves well-formed input structurally identical", () => {
    const input = { a: [1, "two", { b: null }], c: true };
    expect(toWellFormedDeep(input)).toEqual(input);
  });
});
