import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  adoptHandedOffOidc,
  dropOidcCreds,
  HANDOFF_VAR,
  heldOidcCreds,
  type ReexecDeps,
  reexecWithoutOidc,
} from "#app/utils/oidcHandoff";

const URL_VAR = "ACTIONS_ID_TOKEN_REQUEST_URL";
const TOKEN_VAR = "ACTIONS_ID_TOKEN_REQUEST_TOKEN";
const CREDS = {
  requestUrl: "https://oidc.example/token?api=1",
  requestToken: "probe-secret-token",
};

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "oidc-handoff-test-"));
});
afterEach(() => {
  dropOidcCreds();
  delete process.env[HANDOFF_VAR];
  rmSync(scratch, { recursive: true, force: true });
});

function deps(over: Partial<ReexecDeps> = {}): ReexecDeps {
  return {
    execve: vi.fn(() => {
      throw new Error("execve was not expected");
    }) as unknown as ReexecDeps["execve"],
    execPath: process.execPath,
    execArgv: [],
    argv: [process.execPath, "/action/src/entry.ts", "gha"],
    platform: "linux",
    env: { url: CREDS.requestUrl, token: CREDS.requestToken, handoff: undefined },
    tempRoot: () => scratch,
    ...over,
  };
}

describe("reexecWithoutOidc (unit)", () => {
  it("does nothing when the variables are absent", () => {
    const d = deps({ env: { url: undefined, token: undefined, handoff: undefined } });
    expect(reexecWithoutOidc(d)).toBe("clean");
    expect(d.execve).not.toHaveBeenCalled();
  });

  it("replaces the process with one whose environment lacks the variables and names a private handoff", () => {
    process.env[URL_VAR] = CREDS.requestUrl;
    process.env[TOKEN_VAR] = CREDS.requestToken;
    process.env.PROBE_KEEP = "kept";
    const seen: {
      file?: string;
      args?: string[];
      env?: NodeJS.ProcessEnv;
      body?: string;
      mode?: number;
      dirMode?: number;
    } = {};
    const execve = vi.fn((file: string, args: string[], env: NodeJS.ProcessEnv) => {
      seen.file = file;
      seen.args = args;
      seen.env = env;
      const handoff = env[HANDOFF_VAR] as string;
      seen.body = readFileSync(handoff, "utf8");
      seen.mode = statSync(handoff).mode & 0o777;
      seen.dirMode = statSync(join(handoff, "..")).mode & 0o777;
      throw new Error("stop here"); // stands in for the image being replaced
    }) as unknown as ReexecDeps["execve"];
    try {
      expect(() => reexecWithoutOidc(deps({ execve }))).toThrow(/refusing to run/);
    } finally {
      delete process.env[URL_VAR];
      delete process.env[TOKEN_VAR];
      delete process.env.PROBE_KEEP;
    }
    expect(seen.file).toBe(process.execPath);
    expect(seen.args).toEqual([process.execPath, "/action/src/entry.ts", "gha"]);
    expect(seen.env?.[URL_VAR]).toBeUndefined();
    expect(seen.env?.[TOKEN_VAR]).toBeUndefined();
    expect(seen.env?.PROBE_KEEP).toBe("kept");
    // the secret travels in the file only: never in env values or argv
    expect(JSON.stringify(seen.env)).not.toContain(CREDS.requestToken);
    expect(JSON.stringify(seen.args)).not.toContain(CREDS.requestToken);
    expect(JSON.parse(seen.body ?? "{}")).toEqual(CREDS);
    expect(seen.mode).toBe(0o600);
    expect(seen.dirMode).toBe(0o700);
  });

  it("removes the handoff and fails closed when execve throws", () => {
    const execve = vi.fn(() => {
      throw new Error("ENOMEM");
    }) as unknown as ReexecDeps["execve"];
    expect(() => reexecWithoutOidc(deps({ execve }))).toThrow(/could not be replaced.*ENOMEM/);
    expect(readdirOf(scratch)).toEqual([]);
  });

  it("fails closed when process.execve does not exist", () => {
    expect(() => reexecWithoutOidc(deps({ execve: undefined }))).toThrow(/no process\.execve/);
  });

  it("fails closed when the node executable is missing", () => {
    expect(() => reexecWithoutOidc(deps({ execPath: "/nonexistent/node" }))).toThrow(
      /node executable.*cannot be found/,
    );
    expect(() => reexecWithoutOidc(deps({ execPath: "" }))).toThrow(/process\.execPath unset/);
  });

  it("fails closed instead of looping when it is already the re-exec", () => {
    const d = deps({
      env: { url: CREDS.requestUrl, token: CREDS.requestToken, handoff: "/x/iw-oidc-1/creds.json" },
    });
    expect(() => reexecWithoutOidc(d)).toThrow(/already the re-exec/);
    expect(d.execve).not.toHaveBeenCalled();
  });

  it("leaves Windows to the in-process scrub", () => {
    const d = deps({ platform: "win32" });
    expect(reexecWithoutOidc(d)).toBe("unsupported-platform");
    expect(d.execve).not.toHaveBeenCalled();
  });
});

const readdirOf = (dir: string): string[] => readdirSync(dir);

describe("adoptHandedOffOidc", () => {
  function handoff(body: string, mode = 0o600): string {
    const dir = join(scratch, "iw-oidc-abc");
    mkdirSync(dir, { mode: 0o700 });
    const file = join(dir, "creds.json");
    writeFileSync(file, body, { mode });
    process.env[HANDOFF_VAR] = file;
    return file;
  }

  it("does nothing in a process no re-exec started", () => {
    expect(adoptHandedOffOidc()).toBe(false);
    expect(heldOidcCreds()).toBeUndefined();
  });

  it("holds the credentials in memory and deletes the file, the directory and the marker", () => {
    const file = handoff(JSON.stringify(CREDS));
    expect(adoptHandedOffOidc()).toBe(true);
    expect(heldOidcCreds()).toEqual(CREDS);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(file, ".."))).toBe(false);
    expect(process.env[HANDOFF_VAR]).toBeUndefined();
  });

  it("holds nothing when the handoff carried no complete pair", () => {
    handoff(JSON.stringify({ requestUrl: "", requestToken: "" }));
    expect(adoptHandedOffOidc()).toBe(true);
    expect(heldOidcCreds()).toBeUndefined();
  });

  it("refuses a file other users could read, and still deletes it", () => {
    const file = handoff(JSON.stringify(CREDS), 0o644);
    expect(() => adoptHandedOffOidc()).toThrow(/could not be read.*private file/);
    expect(heldOidcCreds()).toBeUndefined();
    expect(existsSync(file)).toBe(false);
  });

  it("refuses a path this action did not write", () => {
    process.env[HANDOFF_VAR] = "/etc/passwd";
    expect(() => adoptHandedOffOidc()).toThrow(/does not name a handoff file/);
    expect(existsSync("/etc/passwd")).toBe(true);
  });

  it("drops the held credentials", () => {
    handoff(JSON.stringify(CREDS));
    adoptHandedOffOidc();
    process.env[URL_VAR] = "u";
    dropOidcCreds();
    expect(heldOidcCreds()).toBeUndefined();
    expect(process.env[URL_VAR]).toBeUndefined();
  });
});

// A real child process on Linux: the guarantee is about /proc/<pid>/environ, which only a real
// process has.
describe.skipIf(process.platform !== "linux")("the re-exec in a real process", () => {
  const probe = join(import.meta.dirname, "__fixtures__", "oidcProbe.ts");
  const repoRoot = join(import.meta.dirname, "..", "..");
  const baseEnv = (): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    RUNNER_TEMP: scratch,
    [URL_VAR]: CREDS.requestUrl,
    [TOKEN_VAR]: CREDS.requestToken,
    PROBE_KEEP: "kept",
  });
  const lines = (stdout: string) =>
    stdout
      .split("\n")
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l) as Record<string, unknown>);

  it("shows neither the process nor a shell it starts any OIDC variable in /proc/<pid>/environ", () => {
    const run = spawnSync(process.execPath, [probe, "report", "a", "b"], {
      cwd: repoRoot,
      env: baseEnv(),
      encoding: "utf8",
    });
    expect(run.status, run.stderr).toBe(0);
    const out = lines(run.stdout);
    const report = out.find((l) => l.report) as Record<string, unknown>;
    expect(report.ownEnvironHasOidc).toBe(false);
    expect(report.shellViewHasOidc).toBe(false);
    expect(report.secretInEnviron).toBe(false);
    expect(report.processEnvHasOidc).toBe(false);
    // the unrelated environment and the arguments come through
    expect(report.other).toBe("kept");
    expect(report.argv).toEqual(["report", "a", "b"]);
    // the handoff carried the credentials, and was removed once read
    expect(report.handoffExistedBeforeAdopt).toBe(true);
    expect(report.held).toEqual(CREDS);
    expect(report.handoffGone).toBe(true);
    expect(report.handoffEnvAfterAdopt).toBeNull();
    expect(readdirOf(scratch)).toEqual([]);
  });

  it("is the same process (pid), re-executed exactly once", () => {
    const run = spawnSync(process.execPath, [probe, "report"], {
      cwd: repoRoot,
      env: baseEnv(),
      encoding: "utf8",
    });
    const boots = lines(run.stdout).filter((l) => l.boot);
    expect(boots).toHaveLength(2);
    expect(boots[0]?.hadOidcVars).toBe(true);
    expect(boots[1]?.hadOidcVars).toBe(false);
    expect(boots[1]?.pid).toBe(boots[0]?.pid);
  });

  it("does not re-exec when the variables are absent", () => {
    const env = baseEnv();
    delete env[URL_VAR];
    delete env[TOKEN_VAR];
    const run = spawnSync(process.execPath, [probe, "report"], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
    });
    const out = lines(run.stdout);
    expect(out.filter((l) => l.boot)).toHaveLength(1);
    expect((out.find((l) => l.report) as Record<string, unknown>).held).toBeNull();
  });

  it("control: without the re-exec the same read does show them", () => {
    const run = spawnSync(process.execPath, [probe, "report", "no-reexec"], {
      cwd: repoRoot,
      env: baseEnv(),
      encoding: "utf8",
    });
    const report = lines(run.stdout).find((l) => l.report) as Record<string, unknown>;
    expect(report.ownEnvironHasOidc).toBe(true);
    expect(report.shellViewHasOidc).toBe(true);
  });

  it("propagates the exit code", () => {
    for (const code of [0, 3, 42]) {
      const run = spawnSync(process.execPath, [probe, "exit", String(code)], {
        cwd: repoRoot,
        env: baseEnv(),
        encoding: "utf8",
      });
      expect(run.status).toBe(code);
    }
  });

  it("propagates a signal: the signalled process is the one the parent started", async () => {
    const child = spawn(process.execPath, [probe, "wait"], {
      cwd: repoRoot,
      env: baseEnv(),
      stdio: ["ignore", "pipe", "inherit"],
    });
    await new Promise<void>((resolve) => {
      child.stdout.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("ready")) resolve();
      });
    });
    const exited = new Promise<string | null>((resolve) =>
      child.once("exit", (_c, s) => resolve(s)),
    );
    child.kill("SIGTERM");
    expect(await exited).toBe("SIGTERM");
  });

  it("fails closed, naming the reason, when the process cannot be replaced", () => {
    for (const [flag, message] of [
      ["no-execve", /no process\.execve/],
      ["bad-execpath", /node executable.*cannot be found/],
    ] as const) {
      const run = spawnSync(process.execPath, [probe, "report", flag], {
        cwd: repoRoot,
        env: baseEnv(),
        encoding: "utf8",
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toMatch(message);
      // the engine never started with the variables present
      expect(lines(run.stdout).find((l) => l.report)).toBeUndefined();
      expect(readdirOf(scratch)).toEqual([]);
    }
  });
});
