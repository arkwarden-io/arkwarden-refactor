import { describe, expect, it } from "vitest";
import { parseBooleanInput, parseEnumInput, parseGlobList } from "#app/utils/config/inputParsers";

describe("parseEnumInput", () => {
  it("reads a word of the set, trimmed and case-folded, from a list or a set", () => {
    expect(parseEnumInput("grouping", " Rule ", ["file", "rule"] as const)).toBe("rule");
    expect(parseEnumInput("severity", "LOW", new Set(["low", "high"]))).toBe("low");
  });

  it("leaves unset or blank unset", () => {
    expect(parseEnumInput("grouping", undefined, ["file"] as const)).toBeUndefined();
    expect(parseEnumInput("grouping", "   ", ["file"] as const)).toBeUndefined();
  });

  it("fails on a word outside the set, naming the input and the words it takes", () => {
    expect(() => parseEnumInput("grouping", " folder ", ["file", "rule"] as const)).toThrow(
      'invalid grouping: "folder" is not one of file, rule.',
    );
  });
});

describe("parseBooleanInput", () => {
  it.each(["true", "1", "YES", " on "])("reads %j as true", (raw) => {
    expect(parseBooleanInput("x", raw)).toBe(true);
  });

  it.each([undefined, "", "false", "0", "No", "OFF"])("reads %j as false", (raw) => {
    expect(parseBooleanInput("x", raw)).toBe(false);
  });

  it("fails on anything else rather than taking it as false", () => {
    expect(() => parseBooleanInput("gitleaks", " ture ")).toThrow(
      'invalid gitleaks: "ture" is not a boolean.',
    );
  });
});

describe("parseGlobList", () => {
  it("splits on commas and newlines and drops blanks", () => {
    expect(parseGlobList("a, b\n\nc ,")).toEqual(["a", "b", "c"]);
  });

  it("is undefined when unset or empty", () => {
    expect(parseGlobList(undefined)).toBeUndefined();
    expect(parseGlobList("")).toBeUndefined();
    expect(parseGlobList(" , \n")).toBeUndefined();
  });
});
