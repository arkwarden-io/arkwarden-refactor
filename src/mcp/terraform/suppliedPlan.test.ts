import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalToolContext } from "#app/mcp/localContext";
import type { ScanScanners } from "#app/mcp/terraform/gateScan";
import { type NamingPolicy, parseNamingPolicy } from "#app/mcp/terraform/namingPolicy";
import { scanNative } from "#app/mcp/terraform/nativeScan";
import { suppliedPlanFor } from "#app/mcp/terraform/suppliedPlanSession";
import { runScan } from "#app/mcp/terraform/tools/scan";
import {
  runVerifyRemediation,
  type VerifyScanners,
} from "#app/mcp/terraform/tools/verifyRemediation";
import type { ScannerOutcome } from "#app/mcp/terraform/types";
import { parseToolSelection } from "#app/utils/config/toolSelection";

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

function ctx(cwd: string, over: Record<string, unknown> = {}): LocalToolContext {
  return {
    payload: { cwd, naming, toolsEnabled: parseToolSelection("all"), ...over },
    toolState: {},
    tmpdir: dir(),
  } as unknown as LocalToolContext;
}

describe("suppliedPlanFor", () => {
  it("reads nothing unless the repository opted in with a naming block", () => {
    const cwd = dir();
    writeFileSync(join(cwd, "plan.json"), PLAN);
    vi.stubEnv("ARKWARDEN_PLAN_JSON_PATH", join(cwd, "plan.json"));
    expect(suppliedPlanFor(ctx(cwd, { naming: null }))).toBeUndefined();
  });

  it("reads the plan $ARKWARDEN_PLAN_JSON_PATH names", () => {
    const cwd = dir();
    const path = join(dir(), "redacted.json");
    writeFileSync(path, PLAN);
    vi.stubEnv("ARKWARDEN_PLAN_JSON_PATH", path);
    expect(suppliedPlanFor(ctx(cwd))?.resourceChanges.map((c) => c.address)).toEqual([
      "azurerm_storage_account.logs",
    ]);
  });

  it("reads a plan.json the workflow left in the workspace, and ignores one the repository commits", () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "ignore" });
    const untracked = dir();
    git(untracked, "init", "-q");
    writeFileSync(join(untracked, "plan.json"), PLAN);
    expect(suppliedPlanFor(ctx(untracked))?.resourceChanges).toHaveLength(1);

    const committed = dir();
    git(committed, "init", "-q");
    writeFileSync(join(committed, "plan.json"), PLAN);
    git(committed, "add", "plan.json");
    expect(suppliedPlanFor(ctx(committed))).toBeUndefined();
  });

  it("ignores a document that is not a plan, or not JSON", () => {
    const cwd = dir();
    const path = join(cwd, "state.json");
    vi.stubEnv("ARKWARDEN_PLAN_JSON_PATH", path);
    writeFileSync(path, JSON.stringify({ version: 4, resources: [] }));
    expect(suppliedPlanFor(ctx(cwd))).toBeUndefined();
    writeFileSync(path, "not json");
    expect(suppliedPlanFor(ctx(cwd))).toBeUndefined();
  });

  it("returns the plan it first read for the rest of the run, even once the file is gone", () => {
    const cwd = dir();
    const path = join(cwd, "tfplan.json");
    writeFileSync(path, PLAN);
    vi.stubEnv("ARKWARDEN_PLAN_JSON_PATH", path);
    const c = ctx(cwd);
    const first = suppliedPlanFor(c);
    rmSync(path);
    expect(suppliedPlanFor(c)).toBe(first);
    expect(first).toBeDefined();
  });
});

describe("the supplied plan through the scan", () => {
  const names = (cwd: string, plan?: ReturnType<typeof suppliedPlanFor>) =>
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
    expect(names(cwd, suppliedPlanFor(ctx(cwd)))).toEqual([["main.tf", 3]]);
  });

  it("gives the ✗→✓ re-scan the plan the scan used, so the finding stays until its name is fixed", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "main.tf"), TF);
    const planPath = join(dir(), "p.json");
    writeFileSync(planPath, PLAN);
    vi.stubEnv("ARKWARDEN_PLAN_JSON_PATH", planPath);
    const c = ctx(cwd);

    // the scan: the real native pack, over the real plan
    const outcome = (opts: { plan?: unknown }): ScannerOutcome[] => [
      scanNative(cwd, { naming, plan: opts.plan as never }),
    ];
    const seen: unknown[] = [];
    const scanners: ScanScanners = {
      runScannersCached: async (_cwd, opts) => {
        seen.push(opts?.plan);
        return outcome(opts ?? {});
      },
      changedTerraformFiles: () => null,
    };
    const scan = await runScan(c, { severity_threshold: "info" }, scanners);
    expect(seen[0]).toBeDefined();
    const ids = scan.concerns.filter((x) => x.rule_id.endsWith("name-invalid")).map((x) => x.id);
    expect(ids).toHaveLength(1);

    // the plan file disappears; the re-scan must still judge the same plan
    rmSync(planPath);
    const verifyOpts: unknown[] = [];
    const verifiers: VerifyScanners = {
      runScanners: async (_cwd, opts) => {
        verifyOpts.push(opts?.plan);
        return outcome(opts ?? {});
      },
    };
    const unfixed = await runVerifyRemediation(c, { concern_ids: ids }, verifiers);
    expect(verifyOpts[0]).toBe(seen[0]);
    expect(unfixed).toMatchObject({ verified: false, remaining: ids });

    // a literal name that meets the rule is a fix the same plan cannot contradict
    writeFileSync(join(cwd, "main.tf"), TF.replace("st$" + "{var.env}", "stprod"));
    const fixed = await runVerifyRemediation(c, { concern_ids: ids }, verifiers);
    expect(fixed).toMatchObject({ verified: true, resolved: ids });
  });
});
