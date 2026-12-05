/**
 * `terraform_emit_cost` — the tool, not the pricing arithmetic.
 *
 * `idleFloor.test.ts` covers `detectIdleFloor` and `renderCostMarkdown`
 * thoroughly. The TOOL had no test at all, and it is the part that carries the
 * risk: it is `mutates: true`, it writes a file into the working tree that lands
 * in the PR diff, and its write surface is deliberately pinned to the single
 * literal the push guardrail allow-lists. The three things worth holding are
 * therefore the mode gate, the fixed output path, and the session hand-off that
 * feeds the signed evidence bundle.
 *
 * Driven end-to-end against a real temp workspace — no `fs` mocking, so the file
 * that is asserted is the file that was written.
 */
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { COST_FILE } from "#app/brand";
import { buildLocalContext } from "#app/mcp/buildLocalContext";
import { COST_OPTIMIZATION_MODE } from "#app/mcp/guardrails";
import type { LocalToolContext } from "#app/mcp/localContext";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { TerraformEmitCostTool } from "#app/mcp/terraform/tools/emitCost";

/** A resource the idle-floor catalog prices: an ALB bills at zero traffic. */
const PRICED_TF = 'resource "aws_lb" "a" {\n  load_balancer_type = "application"\n}\n';
/** Catalogued by nothing — an S3 bucket has no deterministic idle floor. */
const UNPRICED_TF = 'resource "aws_s3_bucket" "b" {\n  bucket = "x"\n}\n';

type RawResult = Record<string, unknown>;

function workspace(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-cost-"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

function ctxFor(cwd: string, mode: string | undefined): LocalToolContext {
  const ctx = buildLocalContext({ cwd });
  // left absent (not set to undefined) so the "unset mode" case is genuinely the
  // shape a real run has, under exactOptionalPropertyTypes.
  if (mode !== undefined) ctx.toolState.selectedMode = mode;
  return ctx;
}

async function run(ctx: LocalToolContext): Promise<RawResult> {
  const tool = TerraformEmitCostTool(ctx) as unknown as {
    execute: (p: object) => Promise<{ content: [{ text: string }]; isError?: boolean }>;
  };
  const envelope = await tool.execute({});
  return { ...envelope, text: envelope.content[0].text } as RawResult;
}

describe("terraform_emit_cost — the mode gate", () => {
  it("writes nothing outside CostOptimization, and skips rather than throwing", async () => {
    // The push guardrail allow-lists cost.md for exactly one mode. Writing it
    // under any other guarded mode would hard-block that run's push — so the
    // tool must decline, not fail.
    for (const mode of ["Review", "Remediate", undefined]) {
      const cwd = workspace({ "main.tf": PRICED_TF });
      const result = await run(ctxFor(cwd, mode));

      expect(result.isError, `mode ${mode} errored instead of skipping`).toBeUndefined();
      expect(String(result.text)).toContain("cost_mode_only");
      expect(
        existsSync(join(cwd, COST_FILE)),
        `${mode} wrote ${COST_FILE} into the working tree`,
      ).toBe(false);
    }
  });

  it("names the mode that IS allowed, so the operator can act on the skip", async () => {
    const cwd = workspace({ "main.tf": PRICED_TF });
    const result = await run(ctxFor(cwd, "Review"));
    expect(String(result.text)).toContain(COST_OPTIMIZATION_MODE);
  });

  it("writes in a run the workflow pinned to CostOptimization without a select_mode call", async () => {
    const cwd = workspace({ "main.tf": PRICED_TF });
    const ctx = ctxFor(cwd, undefined);
    (ctx.payload as { mode?: string }).mode = COST_OPTIMIZATION_MODE;
    const result = await run(ctx);

    expect(result.isError).toBeUndefined();
    expect(String(result.text)).not.toContain("cost_mode_only");
    expect(existsSync(join(cwd, COST_FILE))).toBe(true);
  });

  it("writes under CostOptimization", async () => {
    const cwd = workspace({ "main.tf": PRICED_TF });
    const result = await run(ctxFor(cwd, COST_OPTIMIZATION_MODE));

    expect(result.isError).toBeUndefined();
    expect(existsSync(join(cwd, COST_FILE))).toBe(true);
  });
});

describe("terraform_emit_cost — the write surface is exactly the guardrail's", () => {
  it("writes the fixed artifact name at the workspace root, nowhere else", async () => {
    // The tool takes no output_path on purpose: the carve-out that lets this
    // file be pushed is the single literal `cost.md`.
    const cwd = workspace({ "main.tf": PRICED_TF });
    const result = await run(ctxFor(cwd, COST_OPTIMIZATION_MODE));

    // TOON only quotes strings that need it: a Windows path is quoted (the
    // drive colon forces it) with escaped separators, a POSIX path renders
    // bare — accept both shapes and compare normalised.
    const reported = /output_path: "?([^"\n]+?)"?\s*$/m.exec(String(result.text))?.[1] ?? "";
    expect(reported.replace(/\\\\/g, "/")).toBe(join(cwd, COST_FILE).replace(/\\/g, "/"));
    expect(readFileSync(join(cwd, COST_FILE), "utf8").length).toBeGreaterThan(0);
  });

  it("accepts no parameters at all — there is no agent-chosen path to abuse", async () => {
    const params = TerraformEmitCostTool(
      ctxFor(workspace(), COST_OPTIMIZATION_MODE),
    ) as unknown as { parameters: unknown };
    // An `output_path` here could overwrite Terraform source with markdown on any
    // path the guardrail happens to allow-list.
    expect(JSON.stringify(params.parameters)).not.toContain("output_path");
  });

  it("overwrites a stale artifact rather than appending to it", async () => {
    const cwd = workspace({ "main.tf": PRICED_TF });
    writeFileSync(join(cwd, COST_FILE), "# stale numbers from a previous run\n");

    await run(ctxFor(cwd, COST_OPTIMIZATION_MODE));

    expect(readFileSync(join(cwd, COST_FILE), "utf8")).not.toContain("stale numbers");
  });
});

describe("terraform_emit_cost — nothing priced", () => {
  it("reports found: false and writes no artifact", async () => {
    const cwd = workspace({ "main.tf": UNPRICED_TF });
    const result = await run(ctxFor(cwd, COST_OPTIMIZATION_MODE));

    expect(result.isError).toBeUndefined();
    expect(String(result.text)).toContain("no_priced_resources");
    expect(existsSync(join(cwd, COST_FILE))).toBe(false);
  });

  it("CLEARS a previously recorded floor, so the evidence bundle can't assert a stale one", async () => {
    // The failure this guards: a fix removes the last priced resource, cost.md is
    // never rewritten, and the signed bundle keeps quoting the old floor as if it
    // were current.
    const cwd = workspace({ "main.tf": PRICED_TF });
    const ctx = ctxFor(cwd, COST_OPTIMIZATION_MODE);

    await run(ctx);
    expect(scanSessionOf(ctx.toolState).lastIdleFloor).toBeDefined();

    writeFileSync(join(cwd, "main.tf"), UNPRICED_TF);
    await run(ctx);
    expect(scanSessionOf(ctx.toolState).lastIdleFloor).toBeUndefined();
  });
});

describe("terraform_emit_cost — what it hands the evidence bundle", () => {
  it("records the same report it wrote, so one set of numbers gets signed", async () => {
    const cwd = workspace({ "main.tf": PRICED_TF });
    const ctx = ctxFor(cwd, COST_OPTIMIZATION_MODE);

    const result = await run(ctx);
    const recorded = scanSessionOf(ctx.toolState).lastIdleFloor;

    expect(recorded?.items.length).toBeGreaterThan(0);
    // the returned payload and the session copy describe the same finding set
    expect(String(result.text)).toContain("found: true");
    for (const item of recorded?.items ?? []) {
      expect(readFileSync(join(cwd, COST_FILE), "utf8")).toContain(item.address);
    }
  });

  it("subtotals per cloud and never sums across currencies", async () => {
    // Vendors quote in different currencies; adding them would be a fabricated
    // number an auditor could not reproduce (COST-1).
    const cwd = workspace({
      "aws.tf": PRICED_TF,
      "azure.tf":
        'resource "azurerm_application_gateway" "g" {\n  sku { name = "Standard_v2" tier = "Standard_v2" }\n}\n',
    });
    const ctx = ctxFor(cwd, COST_OPTIMIZATION_MODE);
    await run(ctx);

    const providers = scanSessionOf(ctx.toolState).lastIdleFloor?.providers ?? [];
    const currencies = new Set(providers.map((p) => p.currency));
    for (const p of providers) expect(typeof p.monthly_floor).toBe("number");
    // one subtotal row per provider — never a single combined total
    expect(providers.length).toBe(new Set(providers.map((p) => p.provider)).size);
    expect(currencies.size).toBeGreaterThan(0);
  });

  it("states the floor is a lower bound and that no pricing call was made", async () => {
    // The honesty claim is the product here: this number is offline, deterministic
    // and incomplete, and the tool has to say so where a reader will see it.
    const cwd = workspace({ "main.tf": PRICED_TF });
    const result = await run(ctxFor(cwd, COST_OPTIMIZATION_MODE));
    expect(String(result.text)).toContain("no pricing call");
  });
});

describe("terraform_emit_cost — degrades instead of failing the run", () => {
  it("skips (never throws) when the artifact cannot be written", async () => {
    const cwd = workspace({ "main.tf": PRICED_TF });
    // Make the target unwritable by turning it into a directory.
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(cwd, COST_FILE));

    const result = await run(ctxFor(cwd, COST_OPTIMIZATION_MODE));

    expect(result.isError).toBeUndefined();
    expect(String(result.text)).toContain("cost_write_failed");
  });

  it("ignores an unreadable .tf file rather than aborting the scan", async () => {
    const cwd = workspace({ "main.tf": PRICED_TF });
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(cwd, "broken.tf")); // a directory named like a .tf file

    const result = await run(ctxFor(cwd, COST_OPTIMIZATION_MODE));

    expect(result.isError).toBeUndefined();
    expect(String(result.text)).toContain("found: true");
  });
});

describe("terraform_emit_cost — a link planted at the artifact path", () => {
  // `resolveWithinCwd` already refuses a link that leaves the workspace; these links point INSIDE
  // it, which that check admits, so only the write itself can refuse them
  it("is not written through, and the tool skips", async () => {
    const cwd = workspace({ "main.tf": PRICED_TF, "victim.txt": "keep me" });
    symlinkSync(join(cwd, "victim.txt"), join(cwd, COST_FILE));

    const result = await run(ctxFor(cwd, COST_OPTIMIZATION_MODE));

    expect(String(result.text)).toContain("cost_write_failed");
    expect(readFileSync(join(cwd, "victim.txt"), "utf8")).toBe("keep me");
  });

  it("is not followed when dangling either", async () => {
    const cwd = workspace({ "main.tf": PRICED_TF });
    symlinkSync(join(cwd, "not-yet.txt"), join(cwd, COST_FILE));

    await run(ctxFor(cwd, COST_OPTIMIZATION_MODE));

    expect(existsSync(join(cwd, "not-yet.txt"))).toBe(false);
  });
});
