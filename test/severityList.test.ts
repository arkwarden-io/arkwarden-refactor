import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SEVERITIES, SEVERITY_SCHEMA } from "#app/mcp/terraform/types";

// The severity levels are written once, in `SEVERITIES` (mcp/terraform/severities.ts). The Cloud pins
// the list byte for byte, so a second copy that drifts is a level one surface accepts and
// another refuses. Everything else imports the constant or `SEVERITY_SCHEMA`.
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const CANONICAL = "mcp/terraform/severities.ts";

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

/** the five levels in a row, as an array, a union or an arktype string, in any quoting. */
const LEVELS =
  /['"]critical['"][^\n]{0,8}['"]high['"][^\n]{0,8}['"]medium['"][^\n]{0,8}['"]low['"]/;

describe("the severity list", () => {
  it("is written in one place", () => {
    const copies = sources(root)
      .filter((file) => relative(root, file) !== CANONICAL)
      .filter((file) => LEVELS.test(readFileSync(file, "utf8")))
      .map((file) => relative(root, file));
    expect(copies).toEqual([]);
  });

  it("detects a copy (the scan is not vacuous)", () => {
    expect(LEVELS.test(`const a = ["critical", "high", "medium", "low", "info"]`)).toBe(true);
    expect(LEVELS.test(`type("'critical' | 'high' | 'medium' | 'low' | 'info'")`)).toBe(true);
  });

  it("is what the tool schemas accept", () => {
    expect(SEVERITIES).toEqual(["critical", "high", "medium", "low", "info"]);
    for (const level of SEVERITIES) expect(SEVERITY_SCHEMA(level)).toBe(level);
    expect(SEVERITY_SCHEMA.allows("urgent")).toBe(false);
  });
});
