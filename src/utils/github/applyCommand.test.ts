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
});
