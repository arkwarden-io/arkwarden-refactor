/**
 * ACT-1 — the activity feed's job is to be invisible when it fails, so the tests
 * are mostly about what it does NOT do: throw, block, flood, or reorder.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityRunId,
  emitActivity,
  emitTerminalActivity,
  MAX_EVENTS,
  resetActivityFeed,
} from "#app/utils/cloud/activityFeed";
import { cloudRequest } from "#app/utils/cloud/cloudClient";
import { _resetRegisteredSecrets, registerSecret } from "#app/utils/redact";

vi.mock("#app/utils/cloud/cloudClient", () => ({ cloudRequest: vi.fn() }));

const posted = vi.mocked(cloudRequest);

const target = { apiToken: "tok", repo: { owner: "acme", name: "platform" } };

/** The last body handed to the transport. */
function lastBody(): {
  external_run_id: string;
  events: { seq: number; phase: string; message: string; occurred_at: string }[];
} {
  const call = posted.mock.calls.at(-1)?.[0];
  return call?.json as ReturnType<typeof lastBody>;
}

beforeEach(() => {
  resetActivityFeed();
  posted.mockReset();
  posted.mockResolvedValue(new Response(null, { status: 202 }));
  process.env.GITHUB_RUN_ID = "998877";
});

afterEach(() => {
  delete process.env.GITHUB_RUN_ID;
});

describe("emitActivity", () => {
  it("posts one event keyed on the CI run id, to the repo's activity route", () => {
    const seq = emitActivity(target, { phase: "queued", message: "starting" });
    expect(seq).toBe(0);
    expect(posted).toHaveBeenCalledTimes(1);
    const call = posted.mock.calls[0]?.[0];
    expect(call?.path).toBe("/api/repo/acme/platform/activity");
    expect(call?.method).toBe("POST");
    expect(call?.credential).toBe("tok");
    expect(lastBody().external_run_id).toBe("998877");
    expect(lastBody().events[0]).toMatchObject({ seq: 0, phase: "queued", message: "starting" });
    expect(lastBody().events[0]?.occurred_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  /**
   * These are concurrent, un-awaited POSTs — two can land at the Cloud out of
   * order. `seq` is what the surface sorts by, so it must be assigned at EMIT
   * time and never depend on the transport.
   */
  it("assigns a monotonic seq per run", () => {
    expect(emitActivity(target, { phase: "queued", message: "a" })).toBe(0);
    expect(emitActivity(target, { phase: "progress", message: "b" })).toBe(1);
    expect(emitActivity(target, { phase: "completed", message: "c" })).toBe(2);
  });

  /** The feed is a view of the run, never the record. Nothing it does may reach
   *  the caller — a dropped progress line must not fail a customer's CI. */
  it("never throws or rejects when the Cloud call fails", async () => {
    posted.mockRejectedValue(new Error("ECONNRESET"));
    expect(() => emitActivity(target, { phase: "progress", message: "x" })).not.toThrow();
    // let the swallowed rejection settle; an unhandled one would fail the suite.
    await new Promise((r) => setTimeout(r, 0));
  });

  it("returns synchronously without awaiting the request", () => {
    let settled = false;
    posted.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => {
            settled = true;
            resolve(new Response(null, { status: 202 }));
          }, 50);
        }),
    );
    emitActivity(target, { phase: "progress", message: "slow" });
    expect(settled).toBe(false);
  });

  it("is inert without a run id — a local CLI run has no dashboard run to stream to", () => {
    delete process.env.GITHUB_RUN_ID;
    expect(activityRunId()).toBeNull();
    expect(emitActivity(target, { phase: "queued", message: "x" })).toBeNull();
    expect(posted).not.toHaveBeenCalled();
  });

  it("is inert without an api token — an unlinked OSS run has nowhere to post", () => {
    expect(
      emitActivity({ ...target, apiToken: null }, { phase: "queued", message: "x" }),
    ).toBeNull();
    expect(posted).not.toHaveBeenCalled();
  });

  /**
   * The cap is here, not only server-side, so a pathological agent loop does not
   * even generate the traffic. Unbounded events would mean unbounded rows in
   * someone's database behind a single run.
   */
  it("stops emitting at the per-run cap", () => {
    for (let i = 0; i < MAX_EVENTS + 5; i++) {
      emitActivity(target, { phase: "progress", message: `n${i}` });
    }
    // the last slot is reserved for the terminal event, so progress stops one short
    expect(posted).toHaveBeenCalledTimes(MAX_EVENTS - 1);
    expect(emitActivity(target, { phase: "progress", message: "over" })).toBeNull();
  });

  it.each(["completed", "failed"] as const)(
    "still sends the terminal %s event after a progress loop hit the cap",
    (phase) => {
      for (let i = 0; i < MAX_EVENTS + 5; i++) {
        emitActivity(target, { phase: "progress", message: `n${i}` });
      }
      const before = posted.mock.calls.length;
      const seq = emitActivity(target, { phase, message: "done" });
      expect(seq).toBe(MAX_EVENTS - 1);
      expect(posted).toHaveBeenCalledTimes(before + 1);
      expect(lastBody().events[0]).toMatchObject({ phase, seq: MAX_EVENTS - 1 });
      // and the hard bound still holds
      expect(emitActivity(target, { phase: "failed", message: "again" })).toBeNull();
      expect(posted.mock.calls.length).toBe(MAX_EVENTS);
    },
  );

  it.each(["progress", "failed"] as const)(
    "redacts secrets from a %s message before it is sent",
    (phase) => {
      const secret = "s3cr3t-value-1234567890abcdef";
      registerSecret(secret);
      try {
        emitActivity(target, { phase, message: `tool said token=${secret} and died` });
        const sent = lastBody().events[0]?.message ?? "";
        expect(sent).not.toContain(secret);
        expect(sent).toContain("tool said");
      } finally {
        _resetRegisteredSecrets();
      }
    },
  );

  it("truncates an over-long message rather than dropping the event", () => {
    emitActivity(target, { phase: "progress", message: "x".repeat(5000) });
    expect(lastBody().events[0]?.message.length).toBe(2000);
  });
});

// The terminal event decides whether the post hook stands down, so it is the one event that is
// awaited: it counts as delivered only on an accepted response, after one retry at the same seq.
describe("emitTerminalActivity", () => {
  const completed = { phase: "completed", message: "done" } as const;

  it("reports delivery when the Cloud accepts the event", async () => {
    await expect(emitTerminalActivity(target, completed)).resolves.toBe(true);
    expect(posted).toHaveBeenCalledTimes(1);
    expect(lastBody().events[0]).toMatchObject({ seq: 0, phase: "completed" });
  });

  it("retries once at the same seq after a rejected request, then reports delivery", async () => {
    emitActivity(target, { phase: "progress", message: "working" });
    posted.mockRejectedValueOnce(new Error("ECONNRESET"));

    await expect(emitTerminalActivity(target, completed)).resolves.toBe(true);

    const seqs = posted.mock.calls.map(
      ([req]) => (req.json as ReturnType<typeof lastBody>).events[0]?.seq,
    );
    expect(seqs).toEqual([0, 1, 1]);
  });

  it.each([
    ["a 5xx answer", () => posted.mockResolvedValue(new Response(null, { status: 503 }))],
    ["a rejected request", () => posted.mockRejectedValue(new Error("fetch failed"))],
  ])("reports no delivery when the retry also fails: %s", async (_label, arrange) => {
    arrange();
    await expect(emitTerminalActivity(target, { phase: "failed", message: "boom" })).resolves.toBe(
      false,
    );
    expect(posted).toHaveBeenCalledTimes(2);
  });

  it("reports no delivery when there is nothing to send to", async () => {
    await expect(emitTerminalActivity({ ...target, apiToken: null }, completed)).resolves.toBe(
      false,
    );
    expect(posted).not.toHaveBeenCalled();
  });
});
