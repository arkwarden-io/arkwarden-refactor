import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const scratch = vi.hoisted(() => ({ made: undefined as string | undefined, base: "" }));
vi.mock("#app/mcp/terraform/fencedScratch", () => ({
  fencedScratchDir: (prefix: string) => {
    if (scratch.made === "none") return undefined;
    scratch.made = mkdtempSync(join(scratch.base, prefix));
    return scratch.made;
  },
}));

let stash: typeof import("#app/mcp/terraform/initStash");
let work: string;
let root: string;
let outside: string;

beforeEach(async () => {
  vi.resetModules();
  stash = await import("#app/mcp/terraform/initStash");
  work = mkdtempSync(join(tmpdir(), "initstash-test-"));
  scratch.base = work;
  scratch.made = undefined;
  root = join(work, "root");
  outside = join(work, "outside");
  mkdirSync(join(root, ".terraform"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, ".terraform/marker"), "init output");
  writeFileSync(join(root, ".terraform.lock.hcl"), "# lock\n");
});
afterEach(() => {
  stash.dropAllStashedInit();
  rmSync(work, { recursive: true, force: true });
});

/** stash, then take the lock file out as a tool does, and seal */
function stashAndClean(): void {
  expect(stash.stashInit(root, { dir: true, lock: true })).toBe(true);
  rmSync(join(root, ".terraform.lock.hcl"));
  stash.sealStashedInit(root);
}

describe("initStash", () => {
  it("puts init output and the lock file back", () => {
    stashAndClean();
    expect(stash.restoreStashedInit(root)).toBe(true);
    expect(readFileSync(join(root, ".terraform/marker"), "utf8")).toBe("init output");
    expect(readFileSync(join(root, ".terraform.lock.hcl"), "utf8")).toBe("# lock\n");
  });

  it("does not write through a symlink planted where the lock file goes", () => {
    stashAndClean();
    const target = join(outside, "terraformrc");
    symlinkSync(target, join(root, ".terraform.lock.hcl"));
    // the planted link is what the tool "left", so the seal-time comparison cannot tell
    stash.sealStashedInit(root);
    expect(stash.restoreStashedInit(root)).toBe(false);
    expect(existsSync(target)).toBe(false);
  });

  it("does not copy a symlink standing in for the stashed lock file", () => {
    stashAndClean();
    const secret = join(outside, "secret");
    writeFileSync(secret, "do not copy");
    // the stash is writable by whoever can see it: swap the copy for a link
    const stashed = join(scratch.made as string, readdirSync(scratch.made as string)[0] as string);
    rmSync(join(stashed, ".terraform.lock.hcl"));
    symlinkSync(secret, join(stashed, ".terraform.lock.hcl"));
    expect(stash.restoreStashedInit(root)).toBe(false);
    expect(existsSync(join(root, ".terraform.lock.hcl"))).toBe(false);
  });

  it("does not move a symlink back in place of .terraform", () => {
    stashAndClean();
    const stashed = join(scratch.made as string, readdirSync(scratch.made as string)[0] as string);
    rmSync(join(stashed, ".terraform"), { recursive: true });
    symlinkSync(outside, join(stashed, ".terraform"));
    expect(stash.restoreStashedInit(root)).toBe(false);
    expect(existsSync(join(root, ".terraform"))).toBe(false);
  });

  it("stashes nothing when there is no safe place for it", () => {
    scratch.made = "none";
    expect(stash.stashInit(root, { dir: true, lock: true })).toBe(false);
    expect(existsSync(join(root, ".terraform/marker"))).toBe(true);
  });

  it("refuses to stash a lock file that is a symlink", () => {
    rmSync(join(root, ".terraform.lock.hcl"));
    const secret = join(outside, "secret");
    writeFileSync(secret, "do not copy");
    symlinkSync(secret, join(root, ".terraform.lock.hcl"));
    expect(stash.stashInit(root, { dir: true, lock: true })).toBe(false);
    expect(lstatSync(join(root, ".terraform.lock.hcl")).isSymbolicLink()).toBe(true);
  });

  it("refuses to stash a .terraform that is a symlink", () => {
    rmSync(join(root, ".terraform"), { recursive: true });
    symlinkSync(outside, join(root, ".terraform"));
    expect(stash.stashInit(root, { dir: true, lock: false })).toBe(false);
    expect(existsSync(outside)).toBe(true);
  });
});
