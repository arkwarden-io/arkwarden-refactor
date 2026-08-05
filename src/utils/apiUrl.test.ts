import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getApiUrl, isBackendConfigured } from "#app/utils/apiUrl";

describe("isBackendConfigured", () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.API_URL;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.API_URL;
    else process.env.API_URL = saved;
  });

  it("is false when API_URL is unset (standalone BYOK — dormant seams no-op)", () => {
    delete process.env.API_URL;
    expect(isBackendConfigured()).toBe(false);
  });

  it("is false for an empty API_URL", () => {
    process.env.API_URL = "";
    expect(isBackendConfigured()).toBe(false);
  });

  it("is true when API_URL points at a real backend (hosted SaaS / local dev)", () => {
    process.env.API_URL = "http://localhost:3000";
    expect(isBackendConfigured()).toBe(true);
  });
});

describe("getApiUrl host allowlist", () => {
  let savedUrl: string | undefined;
  let savedHosts: string | undefined;

  beforeEach(() => {
    savedUrl = process.env.API_URL;
    savedHosts = process.env.API_ALLOWED_HOSTS;
  });

  afterEach(() => {
    if (savedUrl === undefined) delete process.env.API_URL;
    else process.env.API_URL = savedUrl;
    if (savedHosts === undefined) delete process.env.API_ALLOWED_HOSTS;
    else process.env.API_ALLOWED_HOSTS = savedHosts;
  });

  it("allows infraweaver.dev and its subdomains", () => {
    delete process.env.API_ALLOWED_HOSTS;
    process.env.API_URL = "https://infraweaver.dev";
    expect(getApiUrl()).toBe("https://infraweaver.dev");
    process.env.API_URL = "https://app.infraweaver.dev";
    expect(getApiUrl()).toBe("https://app.infraweaver.dev");
  });

  it("allows localhost over http (local dev exemption)", () => {
    delete process.env.API_ALLOWED_HOSTS;
    process.env.API_URL = "http://localhost:3000";
    expect(getApiUrl()).toBe("http://localhost:3000");
  });

  it("rejects an unknown host so bearer creds are never sent there", () => {
    delete process.env.API_ALLOWED_HOSTS;
    process.env.API_URL = "https://infraweaver-ui-production.up.railway.app";
    expect(() => getApiUrl()).toThrow(/not allowed/);
  });

  it("allows a host explicitly pinned in API_ALLOWED_HOSTS (self-hosted / Railway)", () => {
    process.env.API_ALLOWED_HOSTS =
      "infraweaver-ui-production.up.railway.app, other.example.com";
    process.env.API_URL = "https://infraweaver-ui-production.up.railway.app";
    expect(getApiUrl()).toBe(
      "https://infraweaver-ui-production.up.railway.app",
    );
  });

  it("still enforces https for a pinned non-local host", () => {
    process.env.API_ALLOWED_HOSTS = "self-hosted.example.com";
    process.env.API_URL = "http://self-hosted.example.com";
    expect(() => getApiUrl()).toThrow(/https/);
  });
});
