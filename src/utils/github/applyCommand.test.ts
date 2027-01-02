import { describe, expect, it } from "vitest";
import { APPLY_COMMAND, isApplyCommand } from "#app/utils/github/applyCommand";

describe("isApplyCommand", () => {
  it("accepts the command on a line of its own, in any case, amid other lines", () => {
    expect(APPLY_COMMAND).toBe("@arkwarden apply");
    expect(isApplyCommand("@arkwarden apply")).toBe(true);
    expect(isApplyCommand("  @Arkwarden   APPLY  ")).toBe(true);
    expect(isApplyCommand("looks good\n@arkwarden apply\nthanks")).toBe(true);
  });

  it("ignores a mention in a sentence, a quote, a code block, or a longer command", () => {
    expect(isApplyCommand("don't run @arkwarden apply yet")).toBe(false);
    expect(isApplyCommand("> @arkwarden apply")).toBe(false);
    expect(isApplyCommand("```\n@arkwarden apply\n```")).toBe(false);
    expect(isApplyCommand("@arkwarden apply all")).toBe(false);
    expect(isApplyCommand("@arkwarden fix all")).toBe(false);
    expect(isApplyCommand(undefined)).toBe(false);
  });

  it.each([
    ["a tilde fence", "~~~\n@arkwarden apply\n~~~"],
    ["a fence left open", "```\n@arkwarden apply"],
    ["a longer fence around a shorter one", "````\n```\n@arkwarden apply\n````"],
    ["an indented code block", "run this:\n\n    @arkwarden apply"],
    ["a tab-indented code block", "\t@arkwarden apply"],
    ["a line that continues a quote", "> the reviewer said\n@arkwarden apply"],
    ["a quote with CRLF endings", "> @arkwarden apply\r\n"],
  ])("REF-57: ignores the command in %s", (_, body) => {
    expect(isApplyCommand(body)).toBe(false);
  });

  it("REF-57: reads the command after a closed fence or a finished quote", () => {
    expect(isApplyCommand("~~~\nx\n~~~\n@arkwarden apply")).toBe(true);
    expect(isApplyCommand("```\r\nx\r\n```\r\n@arkwarden apply\r\n")).toBe(true);
    expect(isApplyCommand("> please apply\n\n@arkwarden apply")).toBe(true);
  });
});
