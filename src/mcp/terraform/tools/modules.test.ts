import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "#app/mcp/server";
import {
  ListModulesTool,
  TerraformModuleGraphTool,
  TerraformModuleInterfaceTool,
} from "#app/mcp/terraform/tools/modules";

type ToolResultShape = { content: [{ type: "text"; text: string }]; isError?: boolean };

async function runTool(t: { execute?: unknown }, params: unknown): Promise<ToolResultShape> {
  const exec = t.execute as (p: unknown, c: unknown) => Promise<ToolResultShape>;
  return exec(params, {});
}

function makeCtx(payload: { cwd?: string; moduleCatalogue?: string }): ToolContext {
  return { payload, toolState: {} } as unknown as ToolContext;
}

describe("module tools + fs helpers", () => {
  let root: string;
  let emptyRoot: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "tf-modtools-"));
    emptyRoot = mkdtempSync(join(tmpdir(), "tf-modtools-empty-"));
    mkdirSync(join(root, "modules", "cloudwatch_logs"), { recursive: true });
    mkdirSync(join(root, "modules", "extra"), { recursive: true });
    writeFileSync(join(root, "modules", "extra", "main.tf"), 'resource "aws_sns_topic" "t" {}');
    writeFileSync(
      join(root, "main.tf"),
      `module "logs" { source = "./modules/cloudwatch_logs" }
module "extra" { source = "./modules/extra" }
module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "~> 5.0"
}`,
    );
    writeFileSync(
      join(root, "modules", "cloudwatch_logs", "variables.tf"),
      `variable "name" {
  type        = string
  description = "log group name"
}
variable "retention" {
  type    = number
  default = 30
}
output "arn" {
  description = "log group arn"
  value       = aws_cloudwatch_log_group.g.arn
}`,
    );
    writeFileSync(join(root, "modules", "cloudwatch_logs", "README.md"), "not terraform");
    // a directory named like a .tf file — collectModuleInterface must skip it
    mkdirSync(join(root, "modules", "cloudwatch_logs", "trap.tf"));
  });

  // no test here may reach a registry
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("no network")));
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
    rmSync(emptyRoot, { recursive: true, force: true });
  });

  describe("ListModulesTool", () => {
    it("combines the catalogue with discovered house modules", async () => {
      const ctx = makeCtx({
        cwd: root,
        moduleCatalogue: "vpc=terraform-aws-modules/vpc/aws ~> 5.0",
      });
      const result = await runTool(ListModulesTool(ctx), {});

      const text = result.content[0].text;
      expect(result.isError).toBeUndefined();
      expect(text).toContain("configured: true");
      expect(text).toContain("terraform-aws-modules/vpc/aws");
      expect(text).toContain("modules/cloudwatch_logs");
      expect(text).toContain("exists: true");
      expect(text).toContain("Prefer these modules");
      // what the house module takes, and a call to start from
      expect(text).toContain("required_inputs[1]{name,type}");
      expect(text).toContain("name = <string>");
      expect(text).toContain("retention");
    });

    it("keeps a run's PR summary: with one to save it reads nothing from outside", async () => {
      const ctx = makeCtx({ cwd: root, moduleCatalogue: "terraform-aws-modules/vpc/aws ~> 5.0" });
      ctx.toolState.summaryFilePath = "/tmp/summary.md";
      const result = await runTool(ListModulesTool(ctx), {});
      expect(fetch).not.toHaveBeenCalled();
      expect(ctx.toolState.thirdPartyTextReason).toBeUndefined();
      expect(result.content[0].text).toContain("terraform-aws-modules/vpc/aws");
    });

    it("falls back to the no-catalogue note when nothing is configured or discovered", async () => {
      const result = await runTool(ListModulesTool(makeCtx({ cwd: emptyRoot })), {});

      const text = result.content[0].text;
      expect(text).toContain("configured: false");
      expect(text).toContain("No catalogue or house modules");
      expect(text).toContain("registry module marked verified");
    });
  });

  describe("TerraformModuleGraphTool", () => {
    it("returns the classified blocks, local dirs, and dependency order", async () => {
      const result = await runTool(TerraformModuleGraphTool(makeCtx({ cwd: root })), {});

      const text = result.content[0].text;
      expect(result.isError).toBeUndefined();
      expect(text).toContain("ok: true");
      expect(text).toContain("declared_in");
      expect(text).toContain("main.tf");
      expect(text).toContain("external_module_count: 1");
      expect(text).toContain("modules/cloudwatch_logs");
    });
  });

  describe("TerraformModuleInterfaceTool", () => {
    it("reports the module's variables, outputs, and required inputs", async () => {
      const result = await runTool(TerraformModuleInterfaceTool(makeCtx({ cwd: root })), {
        module_dir: "modules/cloudwatch_logs",
      });

      const text = result.content[0].text;
      expect(result.isError).toBeUndefined();
      expect(text).toContain("ok: true");
      expect(text).toContain("module_dir: modules/cloudwatch_logs");
      expect(text).toContain("required_variables[1]: name");
      expect(text).toContain("arn");
    });
  });
});
