import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildClaudePretoolGateSource } from "#app/agents/claudePretoolGate";
import { refreshWritePolicy, seedWritePolicy, writePolicyPath } from "#app/agents/writePolicy";
import type { GuardrailContext } from "#app/mcp/guardrails";

vi.mock("#app/mcp/shell", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/mcp/shell")>()),
  resolveRepoRoot: () => "/repo",
}));

function freshTmp(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "arkwarden-wp-")));
}

function ctxFor(dir: string, mode?: string): GuardrailContext {
  return {
    tmpdir: dir,
    toolState: { selectedMode: mode ? { name: mode } : undefined },
    payload: { mode },
  } as unknown as GuardrailContext;
}

describe("seedWritePolicy", () => {
  it("creates the policy file before any shell starts, holding the no-restriction record", () => {
    const dir = freshTmp();
    seedWritePolicy(dir);
    const path = writePolicyPath(dir);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ mode: "" });
    expect(statSync(path).isFile()).toBe(true);
  });

  it("keeps the inode when it runs again", () => {
    const dir = freshTmp();
    seedWritePolicy(dir);
    const ino = statSync(writePolicyPath(dir)).ino;
    seedWritePolicy(dir);
    expect(statSync(writePolicyPath(dir)).ino).toBe(ino);
  });

  it("refuses a name that is not a plain file", () => {
    const dir = freshTmp();
    mkdirSync(writePolicyPath(dir));
    expect(() => seedWritePolicy(dir)).toThrow(/not a regular file/);
  });
});

describe("refreshWritePolicy", () => {
  it("publishes in place, so a read-only mount a shell holds on the file keeps showing the current policy", () => {
    const dir = freshTmp();
    seedWritePolicy(dir);
    const path = writePolicyPath(dir);
    const ino = statSync(path).ino;
    refreshWritePolicy(ctxFor(dir));
    expect(statSync(path).ino).toBe(ino);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ mode: "" });
  });

  it("is not stopped by a directory at a predictable staging name", () => {
    const dir = freshTmp();
    seedWritePolicy(dir);
    mkdirSync(`${writePolicyPath(dir)}.${process.pid}.tmp`);
    refreshWritePolicy(ctxFor(dir));
    expect(JSON.parse(readFileSync(writePolicyPath(dir), "utf8"))).toEqual({ mode: "" });
  });

  it("never writes through a link planted at the policy path", () => {
    const dir = freshTmp();
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "keep");
    symlinkSync(victim, writePolicyPath(dir));
    refreshWritePolicy(ctxFor(dir));
    expect(readFileSync(victim, "utf8")).toBe("keep");
  });

  it("never writes into a file that has a second link", () => {
    const dir = freshTmp();
    seedWritePolicy(dir);
    const other = join(dir, "other.txt");
    linkSync(writePolicyPath(dir), other);
    refreshWritePolicy(ctxFor(dir));
    expect(readFileSync(other, "utf8")).toBe('{"mode":""}');
  });

  it("does not throw when the temp dir is unusable: select_mode must never fail a run", () => {
    expect(() => refreshWritePolicy(ctxFor("/nonexistent/arkwarden-dir"))).not.toThrow();
  });
});

describe("the gate reads the policy path only when it is a plain, singly linked file", () => {
  function gate(dir: string) {
    const script = join(dir, "gate.mjs");
    writeFileSync(script, buildClaudePretoolGateSource([], writePolicyPath(dir)));
    return (file: string) => {
      const result = spawnSync(process.execPath, [script], {
        input: JSON.stringify({
          cwd: dir,
          tool_name: "Write",
          tool_input: { file_path: join(dir, file) },
        }),
        encoding: "utf8",
        // a gate that blocked on a FIFO would run into this and report a signal, not a refusal
        timeout: 15_000,
      });
      return { status: result.status, stderr: result.stderr ?? "" };
    };
  }

  it("allows a write when the published policy has no mode", () => {
    const dir = freshTmp();
    seedWritePolicy(dir);
    expect(gate(dir)("main.tf").status).toBe(0);
  });

  it("allows a write when no policy file exists yet", () => {
    expect(gate(freshTmp())("main.tf").status).toBe(0);
  });

  it("refuses without blocking when the policy path is a FIFO", () => {
    const dir = freshTmp();
    expect(spawnSync("mkfifo", [writePolicyPath(dir)]).status).toBe(0);
    const started = Date.now();
    const { status, stderr } = gate(dir)("main.tf");
    expect(status).toBe(2);
    expect(stderr).toContain("write policy");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("refuses when the policy path is a symlink, a directory or has a second link", () => {
    const linked = freshTmp();
    writeFileSync(join(linked, "real.json"), '{"mode":""}');
    symlinkSync(join(linked, "real.json"), writePolicyPath(linked));
    expect(gate(linked)("main.tf").status).toBe(2);

    const dirAtPath = freshTmp();
    mkdirSync(writePolicyPath(dirAtPath));
    expect(gate(dirAtPath)("main.tf").status).toBe(2);

    const hard = freshTmp();
    seedWritePolicy(hard);
    linkSync(writePolicyPath(hard), join(hard, "alias.json"));
    expect(gate(hard)("main.tf").status).toBe(2);
  });
});
