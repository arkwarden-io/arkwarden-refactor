import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveInside } from "#app/utils/setup/stateGuard";

describe("resolveInside", () => {
  let scratch: string;
  let root: string;
  let elsewhere: string;

  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "iw-guard-")));
    root = join(scratch, "root");
    elsewhere = join(scratch, "elsewhere");
    mkdirSync(root);
    mkdirSync(elsewhere);
  });
  afterEach(() => rmSync(scratch, { recursive: true, force: true }));

  it("returns the real path of something under a root", () => {
    mkdirSync(join(root, "a"));
    expect(resolveInside(join(root, "a"), [root])).toEqual({ ok: true, real: join(root, "a") });
  });

  it("reports a path that does not exist yet as missing, when its parent is inside", () => {
    expect(resolveInside(join(root, "gone"), [root])).toEqual({ ok: false, reason: "missing" });
  });

  it("refuses a path outside every root", () => {
    expect(resolveInside(join(elsewhere, "x"), [root])).toEqual({ ok: false, reason: "outside" });
  });

  it("refuses a missing path whose parent is outside", () => {
    expect(resolveInside(join(elsewhere, "gone"), [root])).toEqual({
      ok: false,
      reason: "outside",
    });
  });

  it("refuses the root itself", () => {
    expect(resolveInside(root, [root])).toEqual({ ok: false, reason: "outside" });
  });

  it("refuses a `..` escape", () => {
    expect(resolveInside(join(root, "..", "elsewhere"), [root])).toEqual({
      ok: false,
      reason: "outside",
    });
  });

  it("refuses a symlink that leaves the root", () => {
    symlinkSync(elsewhere, join(root, "link"));
    expect(resolveInside(join(root, "link"), [root])).toEqual({ ok: false, reason: "outside" });
  });

  it("refuses a file reached through a symlinked directory that leaves the root", () => {
    writeFileSync(join(elsewhere, "auth.json"), "{}");
    symlinkSync(elsewhere, join(root, "dir"));
    expect(resolveInside(join(root, "dir", "auth.json"), [root])).toEqual({
      ok: false,
      reason: "outside",
    });
  });

  it("accepts a symlink that stays inside the root", () => {
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "alias"));
    expect(resolveInside(join(root, "alias"), [root])).toEqual({
      ok: true,
      real: join(root, "real"),
    });
  });

  it("accepts a root that is itself reached through a symlink", () => {
    const viaLink = join(scratch, "rootlink");
    symlinkSync(root, viaLink);
    mkdirSync(join(root, "a"));
    expect(resolveInside(join(root, "a"), [viaLink])).toEqual({ ok: true, real: join(root, "a") });
  });

  it("refuses everything when no root is set or the root does not exist", () => {
    mkdirSync(join(root, "a"));
    expect(resolveInside(join(root, "a"), [undefined, ""])).toEqual({
      ok: false,
      reason: "outside",
    });
    expect(resolveInside(join(root, "a"), [join(scratch, "nope")])).toEqual({
      ok: false,
      reason: "outside",
    });
  });

  it("refuses an empty or relative path", () => {
    expect(resolveInside("", [root])).toEqual({ ok: false, reason: "outside" });
    expect(resolveInside("a/b", [root])).toEqual({ ok: false, reason: "outside" });
  });
});
