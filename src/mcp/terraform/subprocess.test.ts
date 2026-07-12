import { afterEach, describe, expect, it, vi } from "vitest";
import { resetTerraformCliCache, type RunResult, runTf } from "#app/mcp/terraform/subprocess";

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

const ok = (stdout = ""): RunResult => ({ status: 0, stdout, stderr: "", missing: false });
const err = (): RunResult => ({ status: 1, stdout: "", stderr: "boom", missing: false });
const enoent = (): RunResult => ({ status: -1, stdout: "", stderr: "", missing: true });

afterEach(() => resetTerraformCliCache());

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
