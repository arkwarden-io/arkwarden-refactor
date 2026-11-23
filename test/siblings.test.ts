import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { crossRepoRequired, siblingMode } from "./siblings.ts";

describe("the sibling comparisons", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "iw-siblings-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    ["1", true],
    ["true", true],
    ["TRUE", true],
    ["", false],
    ["0", false],
    [undefined, false],
  ])("reads CROSS_REPO_REQUIRED=%s as %s", (value, required) => {
    expect(crossRepoRequired({ CROSS_REPO_REQUIRED: value })).toBe(required);
  });

  it("runs when the sibling is there, whatever CI says", () => {
    const file = join(dir, "contract.json");
    writeFileSync(file, "{}");
    expect(siblingMode(file, {})).toBe("run");
    expect(siblingMode(file, { CROSS_REPO_REQUIRED: "1" })).toBe("run");
  });

  it("skips without the sibling, and fails when CI requires it", () => {
    const missing = join(dir, "missing.json");
    expect(siblingMode(missing, {})).toBe("skip");
    expect(siblingMode(missing, { CROSS_REPO_REQUIRED: "1" })).toBe("fail");
  });
});
