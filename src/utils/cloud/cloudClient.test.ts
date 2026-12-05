import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("#app/utils/cloud/apiFetch", () => ({
  apiFetch: vi.fn(async () => new Response("{}", { status: 200 })),
}));

import { apiFetch } from "#app/utils/cloud/apiFetch";
import { bearer, cloudRequest } from "#app/utils/cloud/cloudClient";
import { releaseCloudCredential, withholdFromCloud } from "#app/utils/cloud/withheldCredentials";

const apiFetchMock = vi.mocked(apiFetch);

afterEach(() => {
  apiFetchMock.mockClear();
});

describe("bearer", () => {
  it("builds the canonical Authorization header", () => {
    expect(bearer("akw_secret")).toEqual({ Authorization: "Bearer akw_secret" });
  });
});

describe("cloudRequest", () => {
  it("refuses a withheld GitHub credential before any request is made", async () => {
    withholdFromCloud("ghp_user_pat");
    try {
      await expect(
        cloudRequest({ path: "/api/repo/o/r/pr/1/summary-comment", credential: "ghp_user_pat" }),
      ).rejects.toThrow(/refusing to send/);
      expect(apiFetchMock).not.toHaveBeenCalled();
    } finally {
      releaseCloudCredential("ghp_user_pat");
    }
    await cloudRequest({ path: "/api/x", credential: "ghp_user_pat" });
    expect(apiFetchMock).toHaveBeenCalledTimes(1);
  });

  it("sets the Authorization header from credential and serializes a JSON body", async () => {
    await cloudRequest({
      path: "/api/repo/o/r/report",
      method: "POST",
      credential: "akw_secret",
      json: { hello: "world" },
    });
    const opts = apiFetchMock.mock.calls[0]?.[0];
    expect(opts?.path).toBe("/api/repo/o/r/report");
    expect(opts?.method).toBe("POST");
    expect(opts?.headers).toMatchObject({
      Authorization: "Bearer akw_secret",
      "content-type": "application/json",
    });
    expect(opts?.body).toBe(JSON.stringify({ hello: "world" }));
    expect(opts?.signal).toBeInstanceOf(AbortSignal);
  });

  it("passes a redirect mode through, and none by default", async () => {
    await cloudRequest({ path: "/api/a", credential: "t", redirect: "manual" });
    expect(apiFetchMock.mock.calls[0]?.[0]?.redirect).toBe("manual");
    await cloudRequest({ path: "/api/b", credential: "t" });
    expect(apiFetchMock.mock.calls[1]?.[0]?.redirect).toBeUndefined();
  });

  it("omits Authorization when no credential is given", async () => {
    await cloudRequest({ path: "/api/public", method: "GET" });
    const opts = apiFetchMock.mock.calls[0]?.[0];
    expect(opts?.headers).not.toHaveProperty("Authorization");
  });

  it("merges extra headers alongside Authorization (e.g. an OIDC side-channel)", async () => {
    await cloudRequest({
      path: "/api/repo/o/r/run-context",
      credential: "job-token",
      headers: { "X-GitHub-OIDC-Token": "oidc.jwt" },
    });
    const opts = apiFetchMock.mock.calls[0]?.[0];
    expect(opts?.headers).toMatchObject({
      Authorization: "Bearer job-token",
      "X-GitHub-OIDC-Token": "oidc.jwt",
    });
  });

  it("passes a pre-serialized body through unchanged (no JSON content-type forced)", async () => {
    await cloudRequest({ path: "/api/raw", method: "PUT", body: "raw-bytes" });
    const opts = apiFetchMock.mock.calls[0]?.[0];
    expect(opts?.body).toBe("raw-bytes");
    expect(opts?.headers).not.toHaveProperty("content-type");
  });
});
