import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type NamingPolicy, parseNamingPolicy } from "#app/mcp/terraform/namingPolicy";
import { scanNative } from "#app/mcp/terraform/nativeScan";
import { readSuppliedPlan } from "#app/mcp/terraform/suppliedPlan";

const dirs: string[] = [];
const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "supplied-plan-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const naming: NamingPolicy = parseNamingPolicy("{}").policy!;
const TF = `resource "azurerm_storage_account" "logs" {
  location = "uksouth"
  name     = "st\${var.env}"
}
`;
const PLAN = JSON.stringify({
  format_version: "1.2",
  resource_changes: [
    {
      address: "azurerm_storage_account.logs",
      mode: "managed",
      type: "azurerm_storage_account",
      name: "logs",
      change: {
        actions: ["create"],
        before: null,
        after: { name: "st-Prod", location: "uksouth" },
        after_unknown: {},
      },
    },
  ],
});

describe("the supplied plan through the scan", () => {
  const names = (cwd: string, plan?: ReturnType<typeof readSuppliedPlan>) =>
    scanNative(cwd, { naming, plan })
      .concerns.filter((c) => c.rule_id.endsWith("name-invalid"))
      .map((c) => [c.location.file, c.location.line]);

  it("finds a name a variable builds only when the plan is supplied", () => {
    const cwd = dir();
    writeFileSync(join(cwd, "main.tf"), TF);
    const planPath = join(dir(), "p.json");
    writeFileSync(planPath, PLAN);
    vi.stubEnv("ARKWARDEN_PLAN_JSON_PATH", planPath);
    expect(names(cwd)).toEqual([]);
    expect(names(cwd, readSuppliedPlan({ payload: { cwd, naming } }))).toEqual([["main.tf", 3]]);
  });
});
