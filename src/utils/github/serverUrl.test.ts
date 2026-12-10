import { afterEach, describe, expect, it, vi } from "vitest";
import { gitServerUrl } from "#app/utils/github/serverUrl";

afterEach(() => vi.unstubAllEnvs());

describe("gitServerUrl", () => {
  it("defaults to public GitHub", () => {
    vi.stubEnv("GITHUB_SERVER_URL", "");
    expect(gitServerUrl()).toBe("https://github.com");
  });

  it("follows GITHUB_SERVER_URL and drops a trailing slash", () => {
    vi.stubEnv("GITHUB_SERVER_URL", "https://ghe.example.com:8443/");
    expect(gitServerUrl()).toBe("https://ghe.example.com:8443");
  });

  it("falls back to public GitHub for a value that is not an http(s) URL", () => {
    vi.stubEnv("GITHUB_SERVER_URL", "file:///etc");
    expect(gitServerUrl()).toBe("https://github.com");
    vi.stubEnv("GITHUB_SERVER_URL", "not a url");
    expect(gitServerUrl()).toBe("https://github.com");
  });
});
