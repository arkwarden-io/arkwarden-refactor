import { describe, expect, it } from "vitest";
import { DRAFT_NOTICE, DRAFT_NOTICE_MARKER, withDraftNotice } from "#app/mcp/draftNotice";

describe("the draft notice on a pull request opened as a draft", () => {
  it("says why it is a draft", () => {
    expect(DRAFT_NOTICE).toMatch(/draft on purpose/);
    expect(DRAFT_NOTICE).toMatch(/no `terraform plan` of this exact commit/);
    expect(DRAFT_NOTICE).toMatch(/never holds cloud credentials/);
  });

  it("names both ways out of draft, including the one the quickstart has", () => {
    expect(DRAFT_NOTICE).toMatch(/plan-verdict --mark-ready/);
    expect(DRAFT_NOTICE).toMatch(/examples\/remediate-advanced\.yml/);
    expect(DRAFT_NOTICE).toMatch(/click \*\*Ready for review\*\*/);
    expect(DRAFT_NOTICE).toMatch(/quickstart workflow has no plan job/);
  });

  it("goes on top of the body and is never added twice", () => {
    const once = withDraftNotice("## Validation (✗ → ✓)\nclean");
    expect(once.startsWith(DRAFT_NOTICE_MARKER)).toBe(true);
    expect(once.endsWith("## Validation (✗ → ✓)\nclean")).toBe(true);
    expect(withDraftNotice(once)).toBe(once);
  });
});
