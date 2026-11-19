import { describe, expect, it, vi } from "vitest";
import { tarballCacheKey, tarballCachePath } from "#app/utils/setup/tarballCache";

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

/**
 * The cache version folds in the path list, so a path that differs between runs
 * means a tarball saved by one run can never be restored by the next.
 */
describe("tarballCachePath", () => {
  it("does not depend on the run's own temp directory", () => {
    vi.stubEnv("RUNNER_TEMP", "/home/runner/work/_temp");
    vi.stubEnv("INFRAWEAVER_TEMP_DIR", "/tmp/infraweaver-aaaaaa");
    const first = tarballCachePath("opencode-linux-x64", "1.18.18");
    vi.stubEnv("INFRAWEAVER_TEMP_DIR", "/tmp/infraweaver-bbbbbb");
    expect(tarballCachePath("opencode-linux-x64", "1.18.18")).toBe(first);
    expect(first).toContain("_temp");
    vi.unstubAllEnvs();
  });

  it("separates packages and versions", () => {
    expect(tarballCachePath("a", "1.0.0")).not.toBe(tarballCachePath("a", "1.0.1"));
    expect(tarballCachePath("@s/a", "1.0.0")).not.toBe(tarballCachePath("a", "1.0.0"));
  });
});
