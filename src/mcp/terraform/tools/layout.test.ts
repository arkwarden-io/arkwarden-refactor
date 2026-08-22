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

/**
 * Every domain module under `terraform/`, RECURSIVELY, minus `tools/` itself.
 *
 * Recursive because a flat scan only guards the directory that happened to hold
 * the offenders when this was written: `refactor/` and `packs/` are domain code
 * too, and a tool put in either would have slipped past. The rule is about where
 * a tool lives, not about how deep the file sits.
 */
function domainModules(dir = TERRAFORM_DIR, prefix = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (e.name === "tools") continue;
      out.push(...domainModules(join(dir, e.name), rel));
    } else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) {
      out.push(rel);
    }
  }
  return out;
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
