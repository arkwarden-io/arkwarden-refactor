import { afterEach, describe, expect, it, vi } from "vitest";
import { TERMINAL_STATE_KEY } from "#app/utils/cloud/runTerminalStatus";
import { RUN_TOKEN_REVOKE_PATH, revokeRunToken } from "#app/utils/cloud/runTokenRevoke";

/**
 * The hook that ends the run token's life with the run.
 *
 * A run token is a repo-bound bearer that mints model budget and releases module
 * credentials; the agent can reach the file it is stored in, so it must not outlive
 * the job that held it.
 */

function stubState(value: string): void {
  vi.stubEnv(`STATE_${TERMINAL_STATE_KEY}`, value);
}

const RUN_STATE = JSON.stringify({
  apiToken: "iwvr_run",
  owner: "acme",
  name: "infra",
  externalRunId: "12345",
});

function stubFetch(status = 200): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => new Response("{}", { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("revokeRunToken", () => {
  it("posts to the revoke route with the run's own bearer and no body", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "");
    stubState(RUN_STATE);
    const fetchMock = stubFetch();

    expect(await revokeRunToken()).toBe("revoked");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`http://localhost:3000${RUN_TOKEN_REVOKE_PATH}`);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer iwvr_run");
    expect(init.body).toBeUndefined();
  });

  it("revokes only the job's own token: two jobs of one run each send their own bearer, never the run id", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = stubFetch();
    for (const apiToken of ["iwvr_job_a", "iwvr_job_b"]) {
      stubState(JSON.stringify({ apiToken, owner: "acme", name: "infra", externalRunId: "12345" }));
      expect(await revokeRunToken()).toBe("revoked");
    }

    const calls = fetchMock.mock.calls as [string, RequestInit][];
    expect(calls.map(([, init]) => (init.headers as Record<string, string>).authorization)).toEqual(
      ["Bearer iwvr_job_a", "Bearer iwvr_job_b"],
    );
    // the Cloud keys the revoke on the bearer; nothing run-wide is sent for it to act on
    for (const [url, init] of calls) {
      expect(url).not.toContain("12345");
      expect(init.body).toBeUndefined();
    }
  });

  it("offers the Cloud whatever bearer the run holds, an org token included", async () => {
    // the Cloud revokes only a machine-minted run token and answers 404 for any
    // other, so the engine need not (and cannot) tell them apart
    vi.stubEnv("API_URL", "http://localhost:3000");
    stubState(
      JSON.stringify({ apiToken: "iwvr_org", owner: "acme", name: "infra", externalRunId: "1" }),
    );
    const fetchMock = stubFetch(404);

    expect(await revokeRunToken()).toBe("not-found");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("treats 401, a second call with an already revoked bearer, as done", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    stubState(RUN_STATE);
    stubFetch(401);

    expect(await revokeRunToken()).toBe("already-revoked");
  });

  it("refuses state with no token", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    stubState(JSON.stringify({ owner: "acme" }));
    const fetchMock = stubFetch();

    expect(await revokeRunToken()).toBe("incomplete-state");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing when the main step never left state", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = stubFetch();

    expect(await revokeRunToken()).toBe("no-state");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses malformed state", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    stubState("{not json");
    const fetchMock = stubFetch();

    expect(await revokeRunToken()).toBe("malformed-state");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("logs a 404 and carries on", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    stubState(RUN_STATE);
    stubFetch(404);

    expect(await revokeRunToken()).toBe("not-found");
  });

  it("logs and moves on when the Cloud has not applied its schema yet (500)", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    stubState(RUN_STATE);
    stubFetch(500);

    expect(await revokeRunToken()).toBe("rejected");
  });

  it("never throws when the Cloud rejects or is unreachable", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    stubState(RUN_STATE);
    stubFetch(500);
    expect(await revokeRunToken()).toBe("rejected");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    expect(await revokeRunToken()).toBe("request-failed");
  });
});
