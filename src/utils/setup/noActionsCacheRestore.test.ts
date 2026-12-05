import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * `@actions/cache`'s restoreCache unpacks the archive it downloads with
 * `tar -xf … -P -C <workspace>` BEFORE returning, so an entry planted under a
 * predictable key can write any file the runner user can write, ahead of the
 * registry digest check the tarball cache relied on. The agent CLI tarballs are
 * therefore always downloaded and verified, never restored from the Actions cache.
 */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|js)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}

describe("agent CLI install", () => {
  it("never restores anything from the Actions cache", () => {
    const srcRoot = fileURLToPath(new URL("../..", import.meta.url));
    const offenders = sourceFiles(srcRoot).filter((f) =>
      /@actions\/cache|restoreCache|saveCache/.test(readFileSync(f, "utf8")),
    );
    expect(offenders).toEqual([]);
  });
});
