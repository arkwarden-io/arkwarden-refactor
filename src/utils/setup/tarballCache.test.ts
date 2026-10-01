import { describe, expect, it } from "vitest";
import { tarballCacheKey } from "#app/utils/setup/tarballCache";

/**
 * The cache is only safe because the digest check still runs on a restored
 * tarball (see the module note). What these pin is the KEY: an entry must never
 * be served for a version it was not built from.
 */
describe("tarballCacheKey", () => {
  it("separates versions, so a resolved range never serves the old artifact", () => {
    expect(tarballCacheKey("opencode-ai", "1.18.18")).not.toBe(
      tarballCacheKey("opencode-ai", "1.18.19"),
    );
  });

  it("separates packages", () => {
    expect(tarballCacheKey("opencode-ai", "1.0.0")).not.toBe(
      tarballCacheKey("@anthropic-ai/claude-code", "1.0.0"),
    );
  });
});
