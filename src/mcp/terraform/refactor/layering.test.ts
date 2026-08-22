import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The properties that make the split worth having.
 *
 * This engine was one 1,581-line module. Splitting it is only an improvement for
 * as long as the parts stay parts — and nothing about seven files in a directory
 * prevents them growing back into one, or growing a cycle, or quietly acquiring
 * the filesystem access that made the original impossible to test against a
 * literal tree. Each assertion below is one of those regressions.
 */
const DIR = import.meta.dirname;

function modules(): string[] {
  return readdirSync(DIR)
    .filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts"))
    .map((n) => n.replace(/\.ts$/, ""));
}

const sourceOf = (m: string) => readFileSync(join(DIR, `${m}.ts`), "utf8");

/** the sibling modules `m` imports. */
function deps(m: string): string[] {
  return [...sourceOf(m).matchAll(/#app\/mcp\/terraform\/refactor\/([a-zA-Z]+)"/g)].map(
    (x) => x[1] as string,
  );
}

describe("refactor module layering", () => {
  it("keeps the filesystem and subprocesses in workspace.ts alone", () => {
    // The reason every other module is pure: the proof can be tested against a
    // literal `SourceFile[]` with no repository, no git and no terraform binary,
    // which is what makes its edge cases cheap enough to actually cover.
    const IMPURE = /from "node:fs"|from "node:child_process"|terraform\/subprocess"/;
    const offenders = modules().filter((m) => m !== "workspace" && IMPURE.test(sourceOf(m)));
    expect(
      offenders,
      `only workspace.ts may touch the filesystem or spawn a process; found: ${offenders.join(", ")}`,
    ).toEqual([]);
  });

  it("has no import cycles", () => {
    // A cycle is how a split collapses back: two modules that need each other
    // are one module wearing two filenames.
    const cycles: string[] = [];
    const seen = new Set<string>();
    const walk = (m: string, path: string[]): void => {
      if (path.includes(m)) {
        cycles.push([...path.slice(path.indexOf(m)), m].join(" -> "));
        return;
      }
      const key = `${path.at(-1) ?? ""}>${m}`;
      if (seen.has(key)) return;
      seen.add(key);
      for (const d of deps(m)) walk(d, [...path, m]);
    };
    for (const m of modules()) walk(m, []);
    expect(cycles, `import cycles: ${cycles.join("; ")}`).toEqual([]);
  });

  it("defines no MCP tool — those live in terraform/tools/", () => {
    const TOOL = /^export function [A-Za-z0-9_]*Tool\s*\(/m;
    const offenders = modules().filter((m) => TOOL.test(sourceOf(m)));
    expect(offenders, `move these tools to terraform/tools/: ${offenders.join(", ")}`).toEqual([]);
  });

  it("gives every module a header explaining what it owns", () => {
    // The original file's value was mostly in its prose. Splitting it would have
    // thrown that away if each part did not say what it is for.
    const undocumented = modules().filter((m) => !sourceOf(m).startsWith("/**"));
    expect(undocumented, `missing a module header: ${undocumented.join(", ")}`).toEqual([]);
  });
});
