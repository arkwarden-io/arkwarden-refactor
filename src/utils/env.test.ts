import { afterEach, describe, expect, it, vi } from "vitest";

import {
  getTempDir,
  githubContext,
  hasEnvVar,
  readEnv,
  readTempDir,
} from "#app/utils/env";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("hasEnvVar", () => {
  it("is true only for a set, non-empty value", () => {
    vi.stubEnv("SOME_VAR", "x");
    expect(hasEnvVar("SOME_VAR")).toBe(true);
    vi.stubEnv("SOME_VAR", "");
    expect(hasEnvVar("SOME_VAR")).toBe(false);
    vi.stubEnv("SOME_VAR", undefined);
    expect(hasEnvVar("SOME_VAR")).toBe(false);
  });
});

describe("readEnv", () => {
  it("trims and returns undefined for blank/unset", () => {
    vi.stubEnv("SOME_VAR", "  value  ");
    expect(readEnv("SOME_VAR")).toBe("value");
    vi.stubEnv("SOME_VAR", "   ");
    expect(readEnv("SOME_VAR")).toBeUndefined();
    vi.stubEnv("SOME_VAR", undefined);
    expect(readEnv("SOME_VAR")).toBeUndefined();
  });
});

describe("getTempDir / readTempDir", () => {
  it("returns the shared temp dir when set", () => {
    vi.stubEnv("INFRAWEAVER_TEMP_DIR", "/tmp/infraweaver-abc");
    expect(readTempDir()).toBe("/tmp/infraweaver-abc");
    expect(getTempDir()).toBe("/tmp/infraweaver-abc");
  });

  it("readTempDir is undefined when unset; getTempDir throws", () => {
    vi.stubEnv("INFRAWEAVER_TEMP_DIR", undefined);
    expect(readTempDir()).toBeUndefined();
    expect(() => getTempDir()).toThrow("INFRAWEAVER_TEMP_DIR not set");
  });

  it("getTempDir surfaces the tool context in its message", () => {
    vi.stubEnv("INFRAWEAVER_TEMP_DIR", undefined);
    expect(() => getTempDir("checkout_pr")).toThrow(
      "INFRAWEAVER_TEMP_DIR not set - checkout_pr must run in infraweaver action context",
    );
  });
});

describe("githubContext", () => {
  it("maps the GITHUB_* env into a typed object, trimming blanks to undefined", () => {
    vi.stubEnv("GITHUB_REPOSITORY", "acme/platform");
    vi.stubEnv("GITHUB_SHA", "deadbeef");
    vi.stubEnv("GITHUB_REF_NAME", "main");
    vi.stubEnv("GITHUB_RUN_ID", "42");
    vi.stubEnv("GITHUB_ACTOR", "");
    const gh = githubContext();
    expect(gh.repository).toBe("acme/platform");
    expect(gh.sha).toBe("deadbeef");
    expect(gh.refName).toBe("main");
    expect(gh.runId).toBe("42");
    expect(gh.actor).toBeUndefined();
  });
});
