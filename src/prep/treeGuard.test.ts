import { afterEach, describe, expect, it, vi } from "vitest";
import { markTreeUntrusted, resetTreeTrust } from "#app/mcp/terraform/treeTrust";
import { assertTreeStillTrusted, InstallNotRunError } from "#app/prep/treeGuard";

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

afterEach(() => resetTreeTrust());

describe("assertTreeStillTrusted", () => {
  it("passes while the tree is trusted", () => {
    expect(() => assertTreeStillTrusted()).not.toThrow();
  });

  it("throws a not-run error once the tree has been marked untrusted", () => {
    markTreeUntrusted("pull request #9 comes from a fork");
    expect(() => assertTreeStillTrusted()).toThrow(InstallNotRunError);
    try {
      assertTreeStillTrusted();
    } catch (error) {
      expect((error as InstallNotRunError).reason).toMatch(
        /became untrusted \(pull request #9 comes from a fork\) before this install command started/,
      );
    }
  });
});
