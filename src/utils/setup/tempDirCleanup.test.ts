import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTempDir, TEMP_DIR_STATE_KEY } from "#app/utils/setup/tempDirCleanup";

const STATE_ENV = `STATE_${TEMP_DIR_STATE_KEY}`;

describe("cleanupTempDir", () => {
  let saved: string | undefined;
  let scratch: string;

  beforeEach(() => {
    saved = process.env[STATE_ENV];
    scratch = mkdtempSync(join(tmpdir(), "iw-cleanup-"));
  });

  afterEach(() => {
    if (saved === undefined) delete process.env[STATE_ENV];
    else process.env[STATE_ENV] = saved;
    rmSync(scratch, { recursive: true, force: true });
  });

  it("removes the directory the main step handed over via state", () => {
    const dir = join(scratch, "arkwarden-abc123");
    mkdirSync(join(dir, "nested"), { recursive: true });
    writeFileSync(join(dir, "nested", "file.txt"), "x");
    process.env[STATE_ENV] = dir;

    cleanupTempDir();

    expect(existsSync(dir)).toBe(false);
  });

  it("is a no-op when the main step never saved a path", () => {
    delete process.env[STATE_ENV];
    expect(() => cleanupTempDir()).not.toThrow();
    expect(existsSync(scratch)).toBe(true);
  });

  // only ever remove a directory we recognise as ours — state is written by
  // the main step, but a wrong value must never turn into `rm -rf` elsewhere.
  it("refuses a path whose leaf is not an arkwarden temp dir", () => {
    const dir = join(scratch, "customer-data");
    mkdirSync(dir);
    process.env[STATE_ENV] = dir;

    cleanupTempDir();

    expect(existsSync(dir)).toBe(true);
  });

  it("tolerates an already-removed directory", () => {
    process.env[STATE_ENV] = join(scratch, "arkwarden-gone");
    expect(() => cleanupTempDir()).not.toThrow();
  });

  // defence in depth behind the workflow-command neutraliser: a state value that does not
  // resolve under the runner's temp roots is never deleted, however it is named.
  describe("state that points outside the run's temp roots", () => {
    let savedTmp: string | undefined;
    let savedRunnerTemp: string | undefined;
    let tmpRoot: string;
    let outside: string;

    beforeEach(() => {
      savedTmp = process.env.TMPDIR;
      savedRunnerTemp = process.env.RUNNER_TEMP;
      tmpRoot = join(scratch, "tmp-root");
      outside = join(scratch, "outside");
      mkdirSync(tmpRoot);
      mkdirSync(outside);
      process.env.TMPDIR = tmpRoot;
      delete process.env.RUNNER_TEMP;
    });
    afterEach(() => {
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
      if (savedRunnerTemp === undefined) delete process.env.RUNNER_TEMP;
      else process.env.RUNNER_TEMP = savedRunnerTemp;
      vi.restoreAllMocks();
    });

    it("removes a temp dir under the temp root", () => {
      const dir = join(tmpRoot, "arkwarden-ok");
      mkdirSync(dir);
      process.env[STATE_ENV] = dir;
      cleanupTempDir();
      expect(existsSync(dir)).toBe(false);
    });

    it("removes a temp dir under RUNNER_TEMP", () => {
      const runnerTemp = join(scratch, "runner-temp");
      mkdirSync(runnerTemp);
      process.env.RUNNER_TEMP = runnerTemp;
      const dir = join(runnerTemp, "arkwarden-ok");
      mkdirSync(dir);
      process.env[STATE_ENV] = dir;
      cleanupTempDir();
      expect(existsSync(dir)).toBe(false);
    });

    it("leaves an arkwarden-named directory outside the roots alone and warns", () => {
      const dir = join(outside, "arkwarden-x");
      mkdirSync(dir);
      writeFileSync(join(dir, "keep.txt"), "x");
      process.env[STATE_ENV] = dir;
      const warn = vi.spyOn(console, "log").mockImplementation(() => {});
      cleanupTempDir();
      expect(existsSync(join(dir, "keep.txt"))).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("::warning::"));
    });

    it("leaves the target of a symlink that escapes the roots alone", () => {
      const target = join(outside, "arkwarden-target");
      mkdirSync(target);
      writeFileSync(join(target, "keep.txt"), "x");
      symlinkSync(target, join(tmpRoot, "arkwarden-link"));
      process.env[STATE_ENV] = join(tmpRoot, "arkwarden-link");
      cleanupTempDir();
      expect(existsSync(join(target, "keep.txt"))).toBe(true);
      expect(realpathSync(join(tmpRoot, "arkwarden-link"))).toBe(realpathSync(target));
    });

    it("refuses a relative path", () => {
      mkdirSync(join(scratch, "arkwarden-rel"));
      process.env[STATE_ENV] = "arkwarden-rel";
      expect(() => cleanupTempDir()).not.toThrow();
      expect(existsSync(join(scratch, "arkwarden-rel"))).toBe(true);
    });
  });
});
