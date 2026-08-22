import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * One place a Terraform tool lives.
 *
 * The domain modules had grown into rule-and-tool hybrids — `normalization.ts`
 * was a detector, a concern builder AND an MCP tool in one file — which meant a
 * reader looking for the tool surface had to know which domain modules happened
 * to carry one, and a change to a tool's description sat in the same file as the
 * parsing it describes. The split is: the domain module computes, the `tools/`
 * module adapts that to an MCP tool.
 *
 * This test is what makes the convention hold. It was written after moving eight
 * tools out of seven domain modules, and its only job is to stop the ninth
 * appearing in the wrong place.
 */
const TERRAFORM_DIR = join(import.meta.dirname, "..");
const TOOL_DECL = /^export function [A-Za-z0-9_]*Tool\s*\(/m;

function domainModules(): string[] {
  return readdirSync(TERRAFORM_DIR, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts") && !e.name.endsWith(".test.ts"))
    .map((e) => e.name);
}

describe("terraform tool layout", () => {
  it("defines no MCP tool outside src/mcp/terraform/tools/", () => {
    const offenders = domainModules().filter((name) =>
      TOOL_DECL.test(readFileSync(join(TERRAFORM_DIR, name), "utf8")),
    );
    expect(
      offenders,
      `these domain modules define an MCP tool; move it to terraform/tools/: ${offenders.join(", ")}`,
    ).toEqual([]);
  });

  it("exports every tools/ module from the tools barrel", () => {
    const dir = join(TERRAFORM_DIR, "tools");
    const modules = readdirSync(dir)
      .filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts"))
      .map((n) => n.replace(/\.ts$/, ""));
    const barrel = readFileSync(join(TERRAFORM_DIR, "tools.ts"), "utf8");
    const missing = modules.filter((m) => !barrel.includes(`#app/mcp/terraform/tools/${m}"`));
    expect(
      missing,
      `present in tools/ but not re-exported from tools.ts: ${missing.join(", ")}`,
    ).toEqual([]);
  });
});
