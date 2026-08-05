import { describe, expect, it } from "vitest";
import {
  canEmbedControlText,
  FRAMEWORKS,
  frameworkById,
  frameworkByName,
} from "#app/mcp/frameworks";

/**
 * The framework registry is HAND-SYNCED with infraweaver-ui's
 * src/features/crosswalk/pack.ts. The Cloud side pins the shared `revision`
 * strings from its own suite (tests/crosswalk-pack.test.ts); this side pins the
 * invariants that live here — lookup keys and the licence gate that decides
 * whether control text may be reproduced.
 */
describe("framework lookups", () => {
  it("finds a framework by display name (the engine's ControlRef.framework)", () => {
    const f = frameworkByName("DORA RTS (EU) 2024/1774");
    expect(f?.id).toBe("dora-rts-2024-1774");
  });

  it("finds a framework by slug id (the Cloud pack / API join key)", () => {
    const f = frameworkById("nist-800-53");
    expect(f?.name).toBe("NIST SP 800-53");
  });

  it("returns undefined rather than throwing for an unknown key", () => {
    expect(frameworkByName("Not A Framework")).toBeUndefined();
    expect(frameworkById("not-a-framework")).toBeUndefined();
  });

  it("keeps ids and names unique — both are used as lookup keys", () => {
    const ids = FRAMEWORKS.map((f) => f.id);
    const names = FRAMEWORKS.map((f) => f.name);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(names).size).toBe(names.length);
  });

  it("round-trips every framework through both lookups", () => {
    for (const f of FRAMEWORKS) {
      expect(frameworkById(f.id)).toBe(f);
      expect(frameworkByName(f.name)).toBe(f);
    }
  });

  it("only permits embedding control text for licences that allow it", () => {
    // `ids-only` is the conservative default for frameworks whose text is
    // copyrighted — reproducing it is the thing we must never do by accident.
    for (const f of FRAMEWORKS) {
      if (f.licence === "ids-only") {
        expect(canEmbedControlText(f.licence)).toBe(false);
      }
    }
    expect(canEmbedControlText("open-government")).toBe(true);
  });
});
