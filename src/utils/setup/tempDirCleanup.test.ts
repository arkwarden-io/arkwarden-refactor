import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
    const dir = join(scratch, "infraweaver-abc123");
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
  it("refuses a path whose leaf is not an infraweaver temp dir", () => {
    const dir = join(scratch, "customer-data");
    mkdirSync(dir);
    process.env[STATE_ENV] = dir;

    cleanupTempDir();

    expect(existsSync(dir)).toBe(true);
  });

  it("tolerates an already-removed directory", () => {
    process.env[STATE_ENV] = join(scratch, "infraweaver-gone");
    expect(() => cleanupTempDir()).not.toThrow();
  });
});
