import { describe, expect, it, vi } from "vitest";
import { $, DEFAULT_MAX_BUFFER, DEFAULT_TIMEOUT_MS } from "#app/utils/shell";

// these tests spawn real subprocesses on purpose: `$` is the primitive under
// every git/checkout/guardrail call, and its failure modes (timeout, output
// cap, secret stripping) only exist at the real process boundary. node is
// invoked via process.execPath so resolution never depends on PATH surviving
// the restricted env filter.
//
// on Windows a child spawned with the restricted (allowlist) env lacks
// SystemRoot, which breaks node's startup — pass it back in explicitly via the
// custom-env mode (merged with the restricted base, so filtering still applies).
const windowsBase: Record<string, string> = process.env.SystemRoot
  ? { SystemRoot: process.env.SystemRoot }
  : {};

function node(script: string, options?: Parameters<typeof $>[2]): string {
  return $(process.execPath, ["-e", script], {
    log: false,
    env: windowsBase,
    ...options,
  });
}

describe("$ subprocess primitive", () => {
  it("returns trimmed stdout on success", () => {
    expect(node("console.log('  hello  ')")).toBe("hello");
  });

  it("throws with the exit code and stderr detail on failure", () => {
    expect(() => node("console.error('boom'); process.exit(3)")).toThrowError(
      /exit code 3(.|\n)*boom/,
    );
  });

  it("includes stdout diagnostics in the failure detail (git writes context to stdout)", () => {
    expect(() => node("console.log('conflict in file.tf'); process.exit(1)")).toThrowError(
      /conflict in file\.tf/,
    );
  });

  it("invokes onError instead of throwing and still returns captured stdout", () => {
    const onError = vi.fn();
    const out = node("console.log('partial'); process.exit(2)", { onError });
    expect(out).toBe("partial");
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ status: 2, stdout: expect.stringContaining("partial") }),
    );
  });

  it("kills a stalled child at timeoutMs and names the timeout", () => {
    expect(() => node("setInterval(() => {}, 1000)", { timeoutMs: 300 })).toThrowError(
      /timed out after 300ms/,
    );
  });

  it("fails with a named cap error when output exceeds maxBuffer", () => {
    expect(() =>
      node("process.stdout.write('x'.repeat(2 * 1024 * 1024))", { maxBuffer: 64 * 1024 }),
    ).toThrowError(/output exceeded the 65536-byte cap/);
  });

  it("has generous defaults (10 min wall clock, 64 MiB output)", () => {
    // pinned so a future "tidy-up" can't silently reintroduce node's 1 MiB
    // spawnSync default that truncated big-PR diffs.
    expect(DEFAULT_TIMEOUT_MS).toBe(600_000);
    expect(DEFAULT_MAX_BUFFER).toBe(64 * 1024 * 1024);
  });

  it("strips secret-bearing env vars from the child by default (restricted mode)", () => {
    process.env.FAKE_EXFIL_TOKEN = "sekrit";
    try {
      const out = node("console.log(process.env.FAKE_EXFIL_TOKEN || 'ABSENT')");
      expect(out).toBe("ABSENT");
    } finally {
      delete process.env.FAKE_EXFIL_TOKEN;
    }
  });

  it("denies secret-bearing vars even under env: 'inherit' (denylist, not allowlist)", () => {
    // "inherit" widens the command surface, not the credential surface: it is
    // a denylist over the full env that still removes secret-bearing names.
    process.env.FAKE_EXFIL_TOKEN = "sekrit";
    try {
      const out = $(process.execPath, ["-e", "console.log(process.env.FAKE_EXFIL_TOKEN || 'ABSENT')"], {
        log: false,
        env: "inherit",
      });
      expect(out).toBe("ABSENT");
    } finally {
      delete process.env.FAKE_EXFIL_TOKEN;
    }
  });
});
