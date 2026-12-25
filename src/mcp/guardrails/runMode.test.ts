// SPDX-License-Identifier: AGPL-3.0-only
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** `runMode` itself, and `select_mode`, which writes the field and refuses a second pick. */
const OWNERS = new Set(["mcp/guardrails/paths.ts", "mcp/selectMode.ts"]);

/** `x.selectedMode`, `x?.selectedMode`, `x["selectedMode"]` or a destructured `{ selectedMode }`. */
const READS = /\.selectedMode\b|\[["']selectedMode["']\]|\{[^}:]*\bselectedMode\b[^}]*\}\s*=/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
  });
}

describe("the run's mode is read through runMode", () => {
  it("has no read of selectedMode that would miss the workflow's pinned mode", () => {
    const offenders = sourceFiles(SRC).flatMap((file) => {
      const name = relative(SRC, file).replace(/\\/g, "/");
      if (OWNERS.has(name)) return [];
      return readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, i) =>
          !/^\s*(\/\/|\*|\/\*)/.test(line) && READS.test(line) ? [`${name}:${i + 1}`] : [],
        );
    });
    expect(offenders).toEqual([]);
  });
});
