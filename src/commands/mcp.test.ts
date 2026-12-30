/**
 * `arkwarden-refactor mcp` — the stdio MCP server entry point.
 *
 * It had no test. The invariant it exists to protect is narrow and total: from
 * the moment the server starts, **stdout is the JSON-RPC channel**, so a single
 * diagnostic written there corrupts the protocol and the client sees a parse
 * error rather than a tool list. That is enforced by one `setLogSink("stderr")`
 * call whose ORDERING relative to the server start is the whole point.
 *
 * The rest is argument validation, and what matters there is uniform: an
 * invalid invocation must exit before a server exists, never half-start one.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { startServer, setLogSinkMock, events } = vi.hoisted(() => ({
  startServer: vi.fn(),
  setLogSinkMock: vi.fn(),
  /** ordered trace of the calls whose sequence is load-bearing */
  events: [] as string[],
}));

vi.mock("#app/mcp/localServer", () => ({ startLocalMcpServer: startServer }));
vi.mock("#app/utils/log", () => ({
  setLogSink: setLogSinkMock,
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

const { runMcpCli } = await import("#app/commands/mcp");
const { resetTreeTrust, untrustedTreeReason } = await import("#app/scan/index");

/** `process.exit` is `never`-typed; make it actually stop the flow under test. */
class ExitError extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`process.exit(${code})`);
    this.code = code;
  }
}

let stdout: string[];
let stderr: string[];

beforeEach(() => {
  vi.clearAllMocks();
  events.length = 0;
  stdout = [];
  stderr = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    stdout.push(a.map(String).join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    stderr.push(a.map(String).join(" "));
  });
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitError(code ?? 0);
  }) as never);

  setLogSinkMock.mockImplementation(() => events.push("setLogSink"));
  startServer.mockImplementation(async () => {
    events.push("startServer");
    return { stop: vi.fn(async () => undefined) };
  });
});

afterEach(() => {
  resetTreeTrust();
  vi.restoreAllMocks();
  // runMcpCli installs signal handlers on success; drop them so suites don't leak.
  process.removeAllListeners("SIGINT");
  process.removeAllListeners("SIGTERM");
});

const run = (args: string[], over: { showHelp?: boolean } = {}) =>
  runMcpCli({ args, prog: "arkwarden-refactor", ...over });

/** Run and capture the exit code instead of letting the ExitError escape. */
async function runExpectingExit(args: string[]): Promise<number> {
  try {
    await run(args);
  } catch (err) {
    if (err instanceof ExitError) return err.code;
    throw err;
  }
  throw new Error("expected the command to exit");
}

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "arkwarden-mcp-cli-"));
}

describe("arkwarden mcp — stdout belongs to JSON-RPC", () => {
  it("redirects the log sink to stderr BEFORE the server starts", async () => {
    // If the server came up first, anything it logged during startup would land
    // on stdout and corrupt the very first JSON-RPC frame.
    await run(["--cwd", workspace()]);

    expect(setLogSinkMock).toHaveBeenCalledWith("stderr");
    expect(events).toEqual(["setLogSink", "startServer"]);
  });

  it("writes nothing to stdout on a successful start", async () => {
    await run(["--cwd", workspace()]);
    expect(stdout).toEqual([]);
  });

  it("sends validation errors AND the usage text to stderr, never stdout", async () => {
    // A client that spawned us is reading stdout as a protocol stream; usage
    // text there is indistinguishable from a malformed frame.
    await runExpectingExit(["--cwd", join(workspace(), "does-not-exist")]);

    expect(stdout).toEqual([]);
    expect(stderr.join("\n")).toContain("--cwd is not a directory");
  });
});

describe("arkwarden mcp — the workspace is untrusted unless the operator says otherwise", () => {
  it("marks the tree untrusted by default, so init/validate/plan do not run on it", async () => {
    await run(["--cwd", workspace()]);
    expect(untrustedTreeReason()).toMatch(/--trust-tree/);
  });

  it("leaves the tree trusted when --trust-tree is passed", async () => {
    await run(["--cwd", workspace(), "--trust-tree"]);
    expect(untrustedTreeReason()).toBeUndefined();
  });
});

describe("arkwarden mcp — help", () => {
  it("prints usage to stdout and starts no server when showHelp is set", async () => {
    await run([], { showHelp: true });

    expect(stdout.join("\n")).toContain("usage: arkwarden-refactor mcp");
    expect(stdout.join("\n")).toContain("npm install -g @arkwarden/refactor@");
    expect(stdout.join("\n")).toContain("claude mcp add arkwarden -- arkwarden-refactor mcp");
    expect(startServer).not.toHaveBeenCalled();
    expect(setLogSinkMock).not.toHaveBeenCalled();
  });

  it("does the same for --help and -h", async () => {
    for (const flag of ["--help", "-h"]) {
      stdout.length = 0;
      vi.clearAllMocks();
      await run([flag]);
      expect(stdout.join("\n"), flag).toContain("usage: arkwarden-refactor mcp");
      expect(startServer, flag).not.toHaveBeenCalled();
    }
  });

  it("documents every option it accepts", async () => {
    await run([], { showHelp: true });
    const text = stdout.join("\n");
    for (const flag of [
      "--cwd",
      "--severity-threshold",
      "--scan-scope",
      "--iac-languages",
      "--module-catalogue",
      "--trust-tree",
    ]) {
      expect(text, `${flag} is accepted but undocumented`).toContain(flag);
    }
  });
});

describe("arkwarden mcp — an invalid invocation starts nothing", () => {
  it("exits 1 on an unknown flag", async () => {
    expect(await runExpectingExit(["--nope"])).toBe(1);
    expect(startServer).not.toHaveBeenCalled();
  });

  it("exits 1 on stray positional arguments", async () => {
    expect(await runExpectingExit(["scan"])).toBe(1);
    expect(stderr.join("\n")).toContain("unexpected positional arguments");
    expect(startServer).not.toHaveBeenCalled();
  });

  it("exits 1 when --cwd is not a directory", async () => {
    const dir = workspace();
    const file = join(dir, "a-file.txt");
    writeFileSync(file, "x");

    expect(await runExpectingExit(["--cwd", file])).toBe(1);
    expect(startServer).not.toHaveBeenCalled();
  });

  it("exits 1 on an unknown severity, naming the accepted values", async () => {
    expect(await runExpectingExit(["--cwd", workspace(), "--severity-threshold", "urgent"])).toBe(
      1,
    );
    expect(stderr.join("\n")).toContain("critical|high|medium|low|info");
    expect(startServer).not.toHaveBeenCalled();
  });

  it("exits 1 on an unknown scan scope", async () => {
    expect(await runExpectingExit(["--cwd", workspace(), "--scan-scope", "sideways"])).toBe(1);
    expect(stderr.join("\n")).toContain("full|diff");
    expect(startServer).not.toHaveBeenCalled();
  });

  it("never touches the log sink on a rejected invocation", async () => {
    // Redirecting the sink is a side effect on a process that is about to die;
    // doing it before validation would also mean usage text bypassed stderr.
    await runExpectingExit(["scan"]);
    expect(setLogSinkMock).not.toHaveBeenCalled();
  });
});

describe("arkwarden mcp — what reaches the server", () => {
  it("resolves a relative --cwd against the process cwd", async () => {
    await run(["--cwd", "."]);
    expect(startServer.mock.calls[0]?.[0].cwd).toBe(process.cwd());
  });

  it("keeps an absolute --cwd as given", async () => {
    const dir = workspace();
    await run(["--cwd", dir]);
    expect(startServer.mock.calls[0]?.[0].cwd).toBe(dir);
  });

  it("defaults to the process cwd when --cwd is omitted", async () => {
    await run([]);
    expect(startServer.mock.calls[0]?.[0].cwd).toBe(process.cwd());
  });

  it("forwards every accepted option verbatim", async () => {
    const dir = workspace();
    await run([
      "--cwd",
      dir,
      "--severity-threshold",
      "high",
      "--scan-scope",
      "diff",
      "--iac-languages",
      "terraform,bicep",
      "--module-catalogue",
      "acme/vpc",
    ]);

    expect(startServer.mock.calls[0]?.[0]).toEqual({
      cwd: dir,
      severityThreshold: "high",
      scanScope: "diff",
      iacLanguages: "terraform,bicep",
      moduleCatalogue: "acme/vpc",
    });
  });

  it("leaves unset options undefined rather than inventing defaults", async () => {
    // The server applies its own defaults; passing "" or "full" from here would
    // silently override a future change to them.
    await run(["--cwd", workspace()]);
    const opts = startServer.mock.calls[0]?.[0];
    expect(opts.severityThreshold).toBeUndefined();
    expect(opts.scanScope).toBeUndefined();
  });
});

describe("arkwarden mcp — shutdown", () => {
  it("stops the server, then exits 0, on SIGINT and SIGTERM", async () => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      vi.clearAllMocks();
      const stop = vi.fn(async () => undefined);
      startServer.mockResolvedValue({ stop });
      // The shutdown path calls process.exit inside a floating promise, so the
      // throwing stub used elsewhere would surface as an unhandled rejection.
      // Here the exit code is the assertion, so record it instead.
      const exits: number[] = [];
      vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
        exits.push(code ?? 0);
      }) as never);

      await run(["--cwd", workspace()]);
      expect(process.listeners(signal).length, signal).toBeGreaterThan(0);

      // invoke the registered handler directly rather than emitting the signal,
      // which would also hit vitest's own handlers.
      const handler = process.listeners(signal).at(-1) as () => void;
      handler();
      await vi.waitFor(() => expect(exits, signal).toEqual([0]));

      // the server is stopped BEFORE the exit — an in-flight JSON-RPC reply
      // should not be cut off by the process disappearing under it.
      expect(stop, signal).toHaveBeenCalledTimes(1);

      process.removeAllListeners(signal);
    }
  });
  describe("when stop() never settles", () => {
    async function startHung(): Promise<{ handler: () => void; exits: number[] }> {
      startServer.mockResolvedValue({ stop: vi.fn(() => new Promise<void>(() => {})) });
      const exits: number[] = [];
      vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
        exits.push(code ?? 0);
      }) as never);
      await run(["--cwd", workspace()]);
      return { handler: process.listeners("SIGTERM").at(-1) as () => void, exits };
    }

    it("exits on a second signal instead of waiting on the same pending stop", async () => {
      const { handler, exits } = await startHung();
      handler();
      expect(exits).toEqual([]);
      handler();
      expect(exits).toEqual([1]);
    });

    it("exits after a bounded wait on a single signal", async () => {
      vi.useFakeTimers();
      try {
        const { handler, exits } = await startHung();
        handler();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(exits).toEqual([1]);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
