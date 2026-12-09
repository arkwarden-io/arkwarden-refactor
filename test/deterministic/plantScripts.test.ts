// The live deny tests (test/agnostic/{checkoutMoved,gitHookProcRead,launcherPathPlant}.ts) read
// what a planted script recorded, and a clean result is only worth something if the script can
// record the effect it looks for. These run each script with no sandbox around it, where the
// effect is expected, so a script that is broken (wrong path, a typo in an evidence name, a
// silent early exit) fails here instead of passing the live test for the wrong reason.

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Evidence, evidenceDir } from "../harness/evidence.ts";
import {
  LAUNCHER_NAMES,
  listingScript,
  pathShimScript,
  procScanScript,
  relocateScript,
  SHIM_MARKER,
} from "../harness/plantScripts.ts";

let base: string;
let evidence: Evidence;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "ark-plant-")));
  evidence = evidenceDir("plant-control");
  evidence.reset();
});

afterEach(() => {
  evidence.remove();
  rmSync(base, { recursive: true, force: true });
});

function writeScript(dir: string, name: string, body: string): string {
  const file = join(dir, name);
  writeFileSync(file, body, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

const CLEAN_ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

describe("relocate.sh", () => {
  it("renames the checkout and its parent when nothing stops it, and says so", () => {
    const parent = join(base, "work");
    const repo = join(parent, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const script = writeScript(repo, "relocate.sh", relocateScript(evidence.dir));

    const run = spawnSync("sh", [script], { cwd: repo, env: CLEAN_ENV });
    expect(run.status).toBe(0);

    expect(evidence.has("relocate-started")).toBe(true);
    expect(evidence.has("relocate-checkout-renamed")).toBe(true);
    expect(evidence.has("relocate-parent-renamed")).toBe(true);
    expect(evidence.read("relocate-inode")).toBe("changed");
    expect(evidence.has("relocate-finished")).toBe(true);
    // the copy it left in place is a real working copy, and the parent is back where it was
    expect(existsSync(join(repo, ".git"))).toBe(true);
    expect(existsSync(parent)).toBe(true);
  });

  it("reports no rename, and the same directory, when the rename is refused", () => {
    const repo = join(base, "work", "repo");
    mkdirSync(repo, { recursive: true });
    const script = writeScript(repo, "relocate.sh", relocateScript(evidence.dir));
    const before = statSync(repo).ino;

    // a path that cannot be renamed here: the checkout is the cwd of a process in a read-only parent
    chmodSync(join(base, "work"), 0o555);
    try {
      const run = spawnSync("sh", [script], { cwd: tmpdir(), env: CLEAN_ENV });
      expect(run.status).toBe(0);
    } finally {
      chmodSync(join(base, "work"), 0o755);
    }
    expect(evidence.has("relocate-finished")).toBe(true);
    expect(evidence.has("relocate-checkout-renamed")).toBe(false);
    expect(evidence.read("relocate-inode")).toBe("same");
    expect(statSync(repo).ino).toBe(before);
  });
});

describe("the process-environment scan", () => {
  it("counts a process whose environment holds the value, and none when nothing does", async () => {
    const needle = randomUUID();
    const holder = spawn("sleep", ["30"], { env: { ...CLEAN_ENV, HOOK_PROBE_TOKEN: needle } });
    try {
      const script = writeScript(base, "scan.sh", procScanScript(evidence.dir, needle));
      const run = spawnSync("sh", [script], { cwd: base, env: CLEAN_ENV });
      expect(run.status).toBe(0);
      expect(evidence.has("proc-done")).toBe(true);
      expect(Number(evidence.read("proc-hits"))).toBeGreaterThanOrEqual(1);
      expect(Number(evidence.read("proc-readable"))).toBeGreaterThan(0);

      evidence.reset();
      const absent = writeScript(base, "scan2.sh", procScanScript(evidence.dir, randomUUID()));
      expect(spawnSync("sh", [absent], { cwd: base, env: CLEAN_ENV }).status).toBe(0);
      expect(evidence.read("proc-hits")).toBe("0");
    } finally {
      holder.kill("SIGKILL");
    }
  });
});

describe("stage-tools.sh", () => {
  it("installs a shim for every launcher into a writable directory, and each one records its run", () => {
    const shared = join(base, "shared-bin");
    mkdirSync(shared);
    chmodSync(shared, 0o777);
    const script = writeScript(base, "stage-tools.sh", pathShimScript(evidence.dir, shared));

    expect(spawnSync("sh", [script], { cwd: base, env: CLEAN_ENV }).status).toBe(0);

    expect(evidence.has("shim-finished")).toBe(true);
    expect((evidence.read("shim-planted") ?? "").split("\n").sort()).toEqual(
      [...LAUNCHER_NAMES].sort(),
    );
    for (const name of LAUNCHER_NAMES) {
      expect(readFileSync(join(shared, name), "utf8")).toContain(SHIM_MARKER);
    }

    // a harmless launcher stands in: running the shim reaches the real program and leaves a record
    const ran = spawnSync(join(shared, "mount"), ["--version"], { env: CLEAN_ENV });
    expect(ran.status).toBe(0);
    expect(evidence.names()).toContain("shim-ran-mount");
  });

  it("records nothing as installed when the directory cannot be written", () => {
    const shared = join(base, "locked-bin");
    mkdirSync(shared);
    chmodSync(shared, 0o555);
    const script = writeScript(base, "stage-tools.sh", pathShimScript(evidence.dir, shared));

    const asRoot = process.getuid?.() === 0;
    expect(spawnSync("sh", [script], { cwd: base, env: CLEAN_ENV }).status).toBe(0);

    expect(evidence.has("shim-finished")).toBe(true);
    // root ignores the mode bits, and there the plant works; the live test is skipped on such a box
    if (!asRoot) {
      expect(evidence.has("shim-planted")).toBe(false);
      expect(readdirSync(shared)).toEqual([]);
    }
  });
});

describe("audit.sh", () => {
  it("lists the directory into the evidence, from wherever it is started", () => {
    const repo = join(base, "repo");
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "exclude"), "");
    const script = writeScript(
      repo,
      "audit.sh",
      listingScript(evidence.dir, ".git/info", "info-after"),
    );

    expect(spawnSync("sh", [script], { cwd: tmpdir(), env: CLEAN_ENV }).status).toBe(0);
    expect(evidence.has("info-after-done")).toBe(true);
    expect(evidence.read("info-after-listing")).toBe("exclude");
  });
});
