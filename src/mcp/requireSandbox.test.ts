// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseRequireSandbox, resolveRequireSandbox } from "#app/mcp/requireSandbox";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("parseRequireSandbox", () => {
  it.each([
    ["true", true],
    ["1", true],
    [" TRUE ", true],
    ["false", false],
    ["0", false],
    ["False", false],
    ["", false],
    ["   ", false],
    [undefined, false],
  ])("reads %j as %s", (raw, expected) => {
    expect(parseRequireSandbox("require_sandbox input", raw)).toBe(expected);
  });

  it.each(["yes", "on", "ture", "2", "enabled", "true false"])(
    "refuses %j, naming where it was read",
    (raw) => {
      expect(() => parseRequireSandbox("require_sandbox input", raw)).toThrow(
        /invalid require_sandbox input: ".*" is not a boolean/,
      );
    },
  );
});

describe("resolveRequireSandbox", () => {
  it("is off when neither the input nor the variable is set", () => {
    expect(resolveRequireSandbox(undefined, undefined)).toBe(false);
  });

  it("is on when either one is on, and off only when both are off", () => {
    expect(resolveRequireSandbox("true", undefined)).toBe(true);
    expect(resolveRequireSandbox(undefined, "1")).toBe(true);
    expect(resolveRequireSandbox("false", "1")).toBe(true);
    expect(resolveRequireSandbox("false", "0")).toBe(false);
  });

  it("refuses an unreadable value from either source, even when the other is on", () => {
    expect(() => resolveRequireSandbox("true", "maybe")).toThrow(
      /invalid ARKWARDEN_REQUIRE_SANDBOX: "maybe"/,
    );
    expect(() => resolveRequireSandbox("maybe", "1")).toThrow(/invalid require_sandbox input/);
  });

  it("reads the runner's INPUT_REQUIRE_SANDBOX and ARKWARDEN_REQUIRE_SANDBOX by default", () => {
    vi.stubEnv("INPUT_REQUIRE_SANDBOX", "");
    vi.stubEnv("ARKWARDEN_REQUIRE_SANDBOX", "");
    expect(resolveRequireSandbox()).toBe(false);
    vi.stubEnv("INPUT_REQUIRE_SANDBOX", "true");
    expect(resolveRequireSandbox()).toBe(true);
    vi.stubEnv("INPUT_REQUIRE_SANDBOX", "");
    vi.stubEnv("ARKWARDEN_REQUIRE_SANDBOX", "1");
    expect(resolveRequireSandbox()).toBe(true);
  });
});

describe("the sandbox host", () => {
  /** A fresh copy of the host module and the package's host, bound under the given environment. */
  async function bindHost(env: Record<string, string>) {
    vi.resetModules();
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const bind = import("#app/mcp/sandboxHost");
    const { getSandboxHost } = await import("@arkwarden/sandbox/host");
    return { bind, getSandboxHost };
  }

  it("is bound without the option when neither the input nor the variable sets it", async () => {
    const { bind, getSandboxHost } = await bindHost({
      INPUT_REQUIRE_SANDBOX: "",
      ARKWARDEN_REQUIRE_SANDBOX: "",
    });
    await bind;
    expect(getSandboxHost().requireSandbox).toBe(false);
  });

  it("hands the package true for the input", async () => {
    const { bind, getSandboxHost } = await bindHost({ INPUT_REQUIRE_SANDBOX: "true" });
    await bind;
    expect(getSandboxHost().requireSandbox).toBe(true);
  });

  it("hands the package true for the variable", async () => {
    const { bind, getSandboxHost } = await bindHost({
      INPUT_REQUIRE_SANDBOX: "",
      ARKWARDEN_REQUIRE_SANDBOX: "1",
    });
    await bind;
    expect(getSandboxHost().requireSandbox).toBe(true);
  });

  it("does not bind a host at all when the value is unreadable", async () => {
    const { bind, getSandboxHost } = await bindHost({ INPUT_REQUIRE_SANDBOX: "ture" });
    await expect(bind).rejects.toThrow(/invalid require_sandbox input: "ture"/);
    expect(() => getSandboxHost()).toThrow();
  });
});
