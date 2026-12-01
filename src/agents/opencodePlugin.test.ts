import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { skipOpencodePluginInstall } from "#app/agents/opencodePlugin";

describe("skipOpencodePluginInstall", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "infraweaver-opencode-config-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // opencode skips its own install when node_modules exists and the lockfile's root names
  // every dependency package.json declares, so that is exactly what must be on disk
  it("leaves node_modules and a lockfile that names every declared dependency", () => {
    skipOpencodePluginInstall(dir);
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const declared = Object.keys(manifest.dependencies);
    const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
    expect(existsSync(join(dir, "node_modules"))).toBe(true);
    expect(declared).toEqual(["@opencode-ai/plugin"]);
    expect(Object.keys(lock.packages[""].dependencies)).toEqual(declared);
  });
});
