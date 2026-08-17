import { afterEach, describe, expect, it, vi } from "vitest";

import { getTempDir, readTempDir, TEMP_DIR_ENV } from "#app/utils/env";

/**
 * Pins that this product's temp dir is `INFRAWEAVER_TEMP_DIR` and that the
 * failure still reads the way the checkout/commit tools surface it — that
 * message is user-facing and assembled from brand constants. The generic
 * accessors (`hasEnvVar`, `readEnv`, `githubContext`) are covered by
 * `@infraweaver-io/core`'s own suite.
 */

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("temp-dir binding", () => {
  it("binds to the branded env var name", () => {
    expect(TEMP_DIR_ENV).toBe("INFRAWEAVER_TEMP_DIR");
  });

  it("returns the shared temp dir when set", () => {
    vi.stubEnv(TEMP_DIR_ENV, "/tmp/infraweaver-abc");
    expect(readTempDir()).toBe("/tmp/infraweaver-abc");
    expect(getTempDir()).toBe("/tmp/infraweaver-abc");
  });

  it("readTempDir is undefined when unset; getTempDir throws", () => {
    vi.stubEnv(TEMP_DIR_ENV, undefined);
    expect(readTempDir()).toBeUndefined();
    expect(() => getTempDir()).toThrow("INFRAWEAVER_TEMP_DIR not set");
  });

  it("surfaces the tool context in its message", () => {
    vi.stubEnv(TEMP_DIR_ENV, undefined);
    expect(() => getTempDir("checkout_pr")).toThrow(
      "INFRAWEAVER_TEMP_DIR not set - checkout_pr must run in infraweaver action context",
    );
  });
});
