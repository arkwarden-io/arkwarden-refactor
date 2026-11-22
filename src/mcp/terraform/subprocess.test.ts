import { type ChildProcess, spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSlotLimiter,
  killProcessTree,
  type RunResult,
  resetTerraformCliCache,
  run,
  runTf,
  runTfAsync,
} from "#app/mcp/terraform/subprocess";
import { markTreeUntrusted, resetTreeTrust } from "#app/mcp/terraform/treeTrust";

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

const ok = (stdout = ""): RunResult => ({ status: 0, stdout, stderr: "", missing: false });
const err = (): RunResult => ({ status: 1, stdout: "", stderr: "boom", missing: false });
const enoent = (): RunResult => ({ status: -1, stdout: "", stderr: "", missing: true });

afterEach(() => {
  resetTerraformCliCache();
  resetTreeTrust();
});

describe("runTf (terraform → tofu fallback)", () => {
  it("uses terraform when it answers, without probing tofu", () => {
    const calls: string[] = [];
    const r = runTf(["fmt"], ".", undefined, (cmd) => {
      calls.push(cmd);
      return ok("formatted");
    });
    expect(r.stdout).toBe("formatted");
    expect(calls).toEqual(["terraform"]);
  });

  it("falls back to tofu (OpenTofu) only when terraform is ABSENT (ENOENT)", () => {
    const calls: string[] = [];
    const r = runTf(["validate"], ".", undefined, (cmd) => {
      calls.push(cmd);
      return cmd === "terraform" ? enoent() : ok("valid");
    });
    expect(r.stdout).toBe("valid");
    expect(calls).toEqual(["terraform", "tofu"]);
  });

  it("does NOT fall back when terraform is present but the command errors (non-zero, not missing)", () => {
    // a real terraform error (parse failure, backend hiccup) must surface as-is —
    // falling back to tofu here would mask the error and re-run pointlessly.
    const calls: string[] = [];
    const r = runTf(["plan"], ".", undefined, (cmd) => {
      calls.push(cmd);
      return err();
    });
    expect(r.status).toBe(1);
    expect(r.missing).toBe(false);
    expect(calls).toEqual(["terraform"]); // tofu never probed
  });

  it("returns terraform's missing result when neither is installed (caller skips)", () => {
    const r = runTf(["fmt"], ".", undefined, () => enoent());
    expect(r.missing).toBe(true);
  });

  it("memoises the resolved CLI so the fallback is probed at most once", () => {
    const calls: string[] = [];
    const runner = (cmd: string): RunResult => {
      calls.push(cmd);
      return cmd === "terraform" ? enoent() : ok();
    };
    runTf(["init"], ".", undefined, runner);
    runTf(["plan"], ".", undefined, runner);
    // first call probes terraform+tofu; second call goes straight to tofu.
    expect(calls).toEqual(["terraform", "tofu", "tofu"]);
  });
});

describe("runTf on an untrusted tree", () => {
  const never = (): RunResult => {
    throw new Error("a command that executes the tree must not be started");
  };

  it.each(["init", "validate", "plan", "show", "providers"])(
    "refuses `%s` without starting it, and says it was not run",
    (sub) => {
      markTreeUntrusted("pull request #7 comes from a fork");
      const r = runTf([sub], ".", undefined, never);
      expect(r.refused).toBe(true);
      expect(r.status).not.toBe(0);
      expect(r.missing).toBe(false);
      expect(r.stderr).toMatch(/^not run:/);
      expect(r.stderr).toContain("pull request #7 comes from a fork");
    },
  );

  it("still runs fmt, which only parses", () => {
    markTreeUntrusted("fork");
    const r = runTf(["fmt", "-check"], ".", undefined, () => ok("main.tf"));
    expect(r.stdout).toBe("main.tf");
    expect(r.refused).toBeUndefined();
  });

  it("refuses through the async path too", async () => {
    markTreeUntrusted("fork");
    const r = await runTfAsync(["init", "-backend=false"], ".", undefined, async () => never());
    expect(r.refused).toBe(true);
  });

  it("runs everything on a trusted tree, as before", () => {
    const r = runTf(["validate"], ".", undefined, () => ok("valid"));
    expect(r.stdout).toBe("valid");
  });
});

describe("createSlotLimiter", () => {
  it("never runs more than max calls at once and starts the rest in arrival order", async () => {
    const limit = createSlotLimiter(2);
    let active = 0;
    let peak = 0;
    const started: number[] = [];
    const task = (id: number) =>
      limit(async () => {
        started.push(id);
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return id;
      });

    const results = await Promise.all([1, 2, 3, 4, 5].map(task));

    expect(results).toEqual([1, 2, 3, 4, 5]);
    expect(peak).toBe(2);
    expect(started).toEqual([1, 2, 3, 4, 5]);
  });

  it("frees the slot when a call rejects", async () => {
    const limit = createSlotLimiter(1);
    const failed = limit(async () => {
      throw new Error("boom");
    });
    const next = limit(async () => "ran");

    await expect(failed).rejects.toThrow("boom");
    await expect(next).resolves.toBe("ran");
  });
});

describe("killProcessTree", () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it.skipIf(process.platform === "win32")(
    "kills a helper the child started, not only the child",
    async () => {
      const child = spawn("sh", ["-c", "sleep 60 & echo $!; wait"], {
        stdio: ["ignore", "pipe", "ignore"],
        detached: true,
      });
      const helper = await new Promise<number>((resolve, reject) => {
        child.once("error", reject);
        child.stdout?.once("data", (chunk: Buffer) => resolve(Number(chunk.toString().trim())));
      });
      expect(alive(helper)).toBe(true);
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      killProcessTree(child);
      await closed;
      await vi.waitFor(() => expect(alive(helper)).toBe(false), { timeout: 3000 });
    },
  );

  it("falls back to the direct child when the group cannot be signalled", () => {
    const kill = vi.fn();
    const group = vi.spyOn(process, "kill").mockImplementation(() => {
      throw new Error("EPERM");
    });
    try {
      killProcessTree({ pid: 4242, kill } as unknown as ChildProcess);
      expect(group).toHaveBeenCalledWith(-4242, "SIGKILL");
      expect(kill).toHaveBeenCalledWith("SIGKILL");
    } finally {
      group.mockRestore();
    }
  });

  it("never signals a group when the child has no pid", () => {
    const kill = vi.fn();
    const group = vi.spyOn(process, "kill");
    try {
      killProcessTree({ pid: undefined, kill } as unknown as ChildProcess);
      expect(group).not.toHaveBeenCalled();
      expect(kill).toHaveBeenCalledWith("SIGKILL");
    } finally {
      group.mockRestore();
    }
  });
});

describe("run with input", () => {
  it("feeds a module to node on stdin, so the program run is the bytes given and no file", () => {
    const program = new TextEncoder().encode(
      "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
    );
    const result = run(
      process.execPath,
      ["--input-type=module", "-", "graph", "a.json"],
      process.cwd(),
      undefined,
      program,
    );
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(["graph", "a.json"]);
  });

  it("keeps stdin closed without input", () => {
    const result = run(
      process.execPath,
      ["-e", 'process.stdin.on("data",()=>process.exit(3))'],
      process.cwd(),
    );
    expect(result.status).toBe(0);
  });
});
