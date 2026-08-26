import { afterEach, describe, expect, it, vi } from "vitest";
import {
  reportTerminalStatus,
  TERMINAL_DONE_KEY,
  TERMINAL_SEQ,
  TERMINAL_STATE_KEY,
} from "#app/utils/cloud/runTerminalStatus";

/**
 * The hook that closes a trail the engine never got to close.
 *
 * Every case here is a run that DIED — cancelled, timed out, OOM-killed. The
 * dashboard's only other recourse is a read-time staleness cutoff, which is a
 * guess about a fact the runner knew for certain.
 */

function stubState(entries: Record<string, string>): void {
  for (const [key, value] of Object.entries(entries)) {
    vi.stubEnv(`STATE_${key}`, value);
  }
}

const STATE = JSON.stringify({
  apiToken: "iwvr_x",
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

describe("reportTerminalStatus", () => {
  it("stands down when the main step already closed the trail", async () => {
    // The common case by far: an ordinary run, success or handled error, emits
    // its own terminal event. A second, contradictory line would be worse than
    // none.
    vi.stubEnv("API_URL", "http://localhost:3000");
    stubState({ [TERMINAL_STATE_KEY]: STATE, [TERMINAL_DONE_KEY]: "1" });
    const fetchMock = stubFetch();

    expect(await reportTerminalStatus()).toBe("already-closed");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing when the main step never ran far enough to leave state", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = stubFetch();
    expect(await reportTerminalStatus()).toBe("no-state");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("closes the trail when the run died without reporting", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "");
    stubState({ [TERMINAL_STATE_KEY]: STATE });
    const fetchMock = stubFetch();

    expect(await reportTerminalStatus()).toBe("closed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:3000/api/repo/acme/infra/activity");
    const body = JSON.parse(init.body as string);
    expect(body.external_run_id).toBe("12345");
    expect(body.events[0].phase).toBe("failed");
    // Past the in-run feed's own cap, so it can never collide with a real event.
    // A collision would be dropped SILENTLY by the server's (org, run, seq)
    // uniqueness — exactly what this event exists to prevent.
    expect(body.events[0].seq).toBe(TERMINAL_SEQ);
  });

  it("never throws when the Cloud rejects or is unreachable", async () => {
    // The job has already reported its result to GitHub; this must not be able
    // to turn a finished run into a red one.
    vi.stubEnv("API_URL", "http://localhost:3000");
    stubState({ [TERMINAL_STATE_KEY]: STATE });
    stubFetch(500);
    expect(await reportTerminalStatus()).toBe("rejected");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    expect(await reportTerminalStatus()).toBe("request-failed");
  });

  it("refuses a half-written state rather than posting a malformed event", async () => {
    vi.stubEnv("API_URL", "http://localhost:3000");
    const fetchMock = stubFetch();

    stubState({ [TERMINAL_STATE_KEY]: "{not json" });
    expect(await reportTerminalStatus()).toBe("malformed-state");

    stubState({ [TERMINAL_STATE_KEY]: JSON.stringify({ apiToken: "x" }) });
    expect(await reportTerminalStatus()).toBe("incomplete-state");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
