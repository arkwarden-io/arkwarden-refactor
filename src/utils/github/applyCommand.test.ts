import { describe, expect, it } from "vitest";
import { APPLY_COMMAND, isApplyCommand } from "#app/utils/github/applyCommand";

describe("isApplyCommand", () => {
  it("accepts the command on a line of its own, in any case, amid other lines", () => {
    expect(APPLY_COMMAND).toBe("@infraweaver apply");
    expect(isApplyCommand("@infraweaver apply")).toBe(true);
    expect(isApplyCommand("  @Infraweaver   APPLY  ")).toBe(true);
    expect(isApplyCommand("looks good\n@infraweaver apply\nthanks")).toBe(true);
  });

  it("ignores a mention in a sentence, a quote, a code block, or a longer command", () => {
    expect(isApplyCommand("don't run @infraweaver apply yet")).toBe(false);
    expect(isApplyCommand("> @infraweaver apply")).toBe(false);
    expect(isApplyCommand("```\n@infraweaver apply\n```")).toBe(false);
    expect(isApplyCommand("@infraweaver apply all")).toBe(false);
    expect(isApplyCommand("@infraweaver fix all")).toBe(false);
    expect(isApplyCommand(undefined)).toBe(false);
  });
});
