import { afterEach, describe, expect, it, vi } from "vitest";
import { cliVersion } from "#app/utils/cliVersion";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("cliVersion", () => {
  it("reports the version the build put in, with nothing set", () => {
    vi.stubGlobal("__CLI_VERSION__", "3.4.5");
    vi.stubEnv("CLI_VERSION", "");
    expect(cliVersion()).toBe("3.4.5");
  });

  it("prefers the build's version over an environment variable", () => {
    vi.stubGlobal("__CLI_VERSION__", "3.4.5");
    vi.stubEnv("CLI_VERSION", "9.9.9");
    expect(cliVersion()).toBe("3.4.5");
  });

  it("falls back to CLI_VERSION for an unbuilt run, then to 0.0.0", () => {
    vi.stubEnv("CLI_VERSION", "1.2.3");
    expect(cliVersion()).toBe("1.2.3");
    vi.stubEnv("CLI_VERSION", "");
    expect(cliVersion()).toBe("0.0.0");
  });

  it("ignores an empty build constant", () => {
    vi.stubGlobal("__CLI_VERSION__", "");
    vi.stubEnv("CLI_VERSION", "1.2.3");
    expect(cliVersion()).toBe("1.2.3");
  });
});
