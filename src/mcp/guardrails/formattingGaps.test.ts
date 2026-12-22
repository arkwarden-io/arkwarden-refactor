// REF-39: what the formatting gate recognises as "whitespace only". `terraform fmt` also inserts the
// spaces around `=` that a hand-written `key="value"` lacks; the gate's normaliser does not, so
// such a rewrite of an unrelated file is not seen as churn (found 22 Dec, the `it.fails` case).
import { describe, expect, it } from "vitest";
import { isFormattingOnlyChange } from "#app/mcp/guardrails";

describe("REF-39 formatting-only changes", () => {
  it("alignment and indentation are churn", () => {
    expect(
      isFormattingOnlyChange(
        'resource "x" "y" {\n  name   =   "a"\n  tags = {\n      Team = "p"\n  }\n}',
        'resource "x" "y" {\n  name = "a"\n  tags = {\n    Team = "p"\n  }\n}',
      ),
    ).toBe(true);
  });

  it("a changed value is not churn", () => {
    expect(isFormattingOnlyChange('name = "a"', 'name = "b"')).toBe(false);
  });

  it("spaces added around a tight `=` are churn", () => {
    expect(isFormattingOnlyChange('Team="platform"', 'Team = "platform"')).toBe(true);
    expect(
      isFormattingOnlyChange(
        'tags = {\n  Team="platform"\n  Env= "prod"\n}',
        'tags = {\n  Team = "platform"\n  Env  = "prod"\n}',
      ),
    ).toBe(true);
    expect(isFormattingOnlyChange("count=var.n == 1 ? 1 : 0", "count = var.n==1 ? 1 : 0")).toBe(
      true,
    );
    expect(isFormattingOnlyChange("a=>b", "a => b")).toBe(true);
  });

  it("a tight `=` rewrite is still not churn when anything else changed", () => {
    expect(isFormattingOnlyChange('Team="platform"', 'Team = "platforms"')).toBe(false);
    expect(isFormattingOnlyChange('Team="platform"', 'Owner = "platform"')).toBe(false);
    expect(isFormattingOnlyChange("count = 1", "count = 2")).toBe(false);
    expect(isFormattingOnlyChange("a == b", "a = b")).toBe(false);
    expect(isFormattingOnlyChange("a <= b", "a < b")).toBe(false);
  });

  it("spacing around `=` inside a string, a comment or a heredoc is content, not formatting", () => {
    expect(isFormattingOnlyChange('name = "a=b"', 'name = "a = b"')).toBe(false);
    expect(isFormattingOnlyChange("# a=b", "# a = b")).toBe(false);
    const heredoc = (line: string) => `user_data = <<-EOT\n  ${line}\nEOT`;
    expect(isFormattingOnlyChange(heredoc("A=b"), heredoc("A = b"))).toBe(false);
    // the line after the heredoc is code again
    expect(isFormattingOnlyChange(`${heredoc("A=b")}\nx="y"`, `${heredoc("A=b")}\nx = "y"`)).toBe(
      true,
    );
  });
});
