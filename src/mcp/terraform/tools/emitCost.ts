import { readFileSync } from "node:fs";
import { join } from "node:path";
import { errorMessage } from "@arkwarden/core/errors";
import { type } from "arktype";
import { COST_FILE, PRODUCT_NAME } from "#app/brand";
import { COST_OPTIMIZATION_MODE, runMode } from "#app/mcp/guardrails";
import type { LocalToolContext } from "#app/mcp/localContext";
import { walkTfFiles } from "#app/mcp/modules";
import { resolveWithinCwdKeepingName } from "#app/mcp/pathWithinCwd";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { indexTfResources } from "#app/mcp/terraform/cspm";
import { writeEmittedArtefact } from "#app/mcp/terraform/emittedArtefacts";
import {
  detectIdleFloor,
  IDLE_FLOOR_DOES_NOT_ASSERT,
  renderCostMarkdown,
} from "#app/mcp/terraform/idleFloor";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { skipResult } from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";
import packageJson from "#package.json" with { type: "json" };

/** No `output_path`: the artifact name is FIXED. The guardrail carve-out that
 *  lets this file be pushed is the single literal `cost.md` (see
 *  `COST_ALLOWED_PATHS`), so an agent-chosen path could either be rejected at
 *  push time or — worse, for a path like `main.tf` that IS allow-listed —
 *  overwrite Terraform source with markdown. Fixing the name makes the tool's
 *  write surface exactly the surface the guardrail permits. */
const TerraformEmitCostParams = type({});

/** Read every `.tf` file under `cwd` into `{ file, hcl }` pairs for the resource index. */
function readTfFiles(cwd: string): { file: string; hcl: string }[] {
  const out: { file: string; hcl: string }[] = [];
  for (const file of walkTfFiles(cwd)) {
    try {
      out.push({ file, hcl: readFileSync(join(cwd, file), "utf8") });
    } catch {
      // unreadable file — skip
    }
  }
  return out;
}

export function TerraformEmitCostTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_emit_cost",
    description:
      "Compute the credential-free IDLE FLOOR — what this configuration bills at ZERO traffic — and write " +
      `it as a \`${COST_FILE}\` artifact for the PR. Needs NO cloud credentials, NO pricing API key and makes ` +
      "NO network call: prices come from bundled snapshots of public AWS and Azure list prices, so it works offline " +
      "in the free tier. Reports only the DETERMINISTIC portion of cost (reserved compute, provisioned " +
      "gateways, provisioned cache) — never a monthly total, because usage-dependent lines (data processed, " +
      "requests, egress) are not derivable from Terraform and quoting them would be a guess; a resource whose " +
      "tier it cannot identify is listed as unpriced rather than estimated. Use it to justify a " +
      "CostOptimization fix: the floor is the part a right-sizing PR actually removes. CostOptimization mode " +
      "only (that is the one mode whose push allows the artifact). Returns " +
      "`found: false` (never an error) when nothing is priced. AWS and Azure resource types today; each cloud is " +
      "subtotalled in its OWN currency and the two are never converted or added together.",
    parameters: TerraformEmitCostParams,
    // writes a file that lands in the PR diff — mutating for subagent purposes.
    mutates: true,
    reach: "local",
    execute: execute(async () => {
      // Mode gate, mirroring terraform_module_docs: the push guardrail only
      // allow-lists `cost.md` for CostOptimization, so writing it under any other
      // guarded mode would hard-block that run's push. Skip, never throw.
      const mode = runMode(ctx);
      if (mode !== COST_OPTIMIZATION_MODE) {
        return skipResult(
          "cost_mode_only",
          `the cost artifact is written by the ${COST_OPTIMIZATION_MODE} mode only (this run is ${mode ?? "unset"}) — its push allow-list is the one that permits ${COST_FILE}`,
          { key: "found", reasonKey: "reason", extra: { items: [], providers: [] } },
        );
      }

      const cwd = ctx.payload.cwd ?? process.cwd();
      const target = resolveWithinCwdKeepingName(cwd, COST_FILE);
      const session = scanSessionOf(ctx.toolState);

      const report = detectIdleFloor(indexTfResources(readTfFiles(cwd)));
      if (report.items.length === 0) {
        // Clear any earlier report: a re-run after a fix that removed the last
        // priced resource must not leave the evidence bundle asserting the OLD
        // floor while cost.md was never rewritten.
        session.lastIdleFloor = undefined;
        return skipResult(
          "no_priced_resources",
          "no resources from the idle-floor catalog were priced in this configuration",
          {
            key: "found",
            reasonKey: "reason",
            extra: { items: [], providers: [], unpriced: report.unpriced },
          },
        );
      }

      const markdown = renderCostMarkdown(report, packageJson.version);
      try {
        // the workspace is shell-writable: write without following a link at the path
        writeEmittedArtefact(ctx.toolState, cwd, target, markdown);
      } catch (e) {
        return skipResult(
          "cost_write_failed",
          `could not write the cost artifact to ${target}: ${errorMessage(e)}`,
          { key: "found", reasonKey: "reason", extra: { items: [], providers: [] } },
        );
      }

      // Hand the report to the session so the evidence bundle can carry the same
      // numbers without recomputing them (one source, one set of bytes signed).
      session.lastIdleFloor = report;

      // One subtotal per cloud, joined for display — never summed, because the
      // vendors quote in different currencies.
      const floors = report.providers
        .map((p) => `${p.currency} ${p.monthly_floor.toFixed(2)}`)
        .join(" + ");
      log.info(
        `» terraform_emit_cost: ${floors}/mo idle floor ` +
          `across ${report.items.length} resource(s) → ${target}` +
          (report.unpriced.length ? ` (${report.unpriced.length} unpriced)` : ""),
      );
      return toolOk({
        found: true,
        output_path: target,
        providers: report.providers.map((p) => ({
          provider: p.provider,
          currency: p.currency,
          region: p.region,
          priced_at: p.priced_at,
          monthly_floor: p.monthly_floor,
        })),
        items: report.items,
        // Catalogued resources whose tier wasn't identifiable — the floor is a
        // lower bound by exactly these, and saying so is the point.
        unpriced: report.unpriced,
        note:
          `Idle floor only — ${IDLE_FLOOR_DOES_NOT_ASSERT} ` +
          `${PRODUCT_NAME} holds no cloud credentials and made no pricing call.`,
      });
    }),
  });
}
