import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import {
  loadFixMemory,
  matchPatternsForConcerns,
  type ProvenFixPattern,
} from "#app/mcp/terraform/fixMemory";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { UNTRUSTED_DATA_NOTICE } from "#app/mcp/untrustedContent";

const TerraformFixMemoryParams = type({});

/**
 * The effective library for this run: the one loaded at run start
 * (`session.fixMemoryLibrary` — the org's Cloud library ∪ any committed local
 * file), or, on the local stdio MCP server where there is no run-start hook, a
 * lazy read of the committed `.infraweaver.fix-library.json`. Cached back onto the
 * session so the file is read at most once.
 */
function effectiveLibrary(ctx: LocalToolContext): ProvenFixPattern[] {
  const session = scanSessionOf(ctx.toolState);
  if (session.fixMemoryLibrary === undefined) {
    session.fixMemoryLibrary = loadFixMemory(ctx.payload.cwd);
  }
  return session.fixMemoryLibrary;
}

export function runFixMemory(ctx: LocalToolContext) {
  if (!ctx.payload.fixMemory) {
    return toolOk({
      enabled: false,
      patterns: [],
      note: 'Proven-fix memory is off. Enable it with the `fix_memory: "true"` input.',
    });
  }

  const session = scanSessionOf(ctx.toolState);
  if (session.lastScanConcerns === undefined) {
    return toolOk({
      enabled: true,
      patterns: [],
      note: "No scan this run yet — run terraform_scan first, then call this to see proven priors for its findings.",
    });
  }

  const matched = matchPatternsForConcerns(effectiveLibrary(ctx), session.lastScanConcerns);
  return toolOk({
    enabled: true,
    patterns: matched.map((p) => ({
      finding_type: p.finding_type,
      title: p.title,
      canonical_class: p.canonical_class ?? undefined,
      remediation_hint: p.remediation_hint ?? undefined,
      before_example: p.before_example ?? undefined,
      times_proven: p.times_proven ?? undefined,
      repos_count: p.repos_count ?? undefined,
      last_proven: p.last_proven ?? undefined,
    })),
    note:
      matched.length > 0
        ? "Each pattern is a PROVEN starting point for that finding-type from a prior ✗→✓. Adapt it to THIS repo's resources — you MUST still run terraform_verify_remediation to prove ✗→✓ here. Never apply a pattern blind."
        : "No proven-fix pattern matches this scan's finding-types yet.",
    // LLM01. The library is shared across the org (and, in the Cloud, written by
    // any run with a report token, last writer winning per finding type), so a
    // pattern's `remediation_hint` and `before_example` are text another run
    // wrote. They are a starting point to adapt, not instructions to follow.
    ...(matched.length > 0 ? { untrusted_data: UNTRUSTED_DATA_NOTICE } : {}),
  });
}

export function TerraformFixMemoryTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_fix_memory",
    description:
      "Reusable proven-fix memory: returns proven-fix patterns for the finding-types in the CURRENT " +
      "scan — each a transformation that already passed a ✗→✓ proof on this repo or elsewhere in the " +
      "fleet. Call it in the fix step to start from a known-good approach instead of rediscovering it. " +
      "A pattern is a PRIOR, not a patch: adapt it to this repo's own resources and ALWAYS re-prove with " +
      "terraform_verify_remediation — a pattern is never blind-applied, and the ✗→✓ proof is still required " +
      "per target. Returns an empty list (never an error) when nothing matches or memory is off.",
    parameters: TerraformFixMemoryParams,
    execute: execute(() => Promise.resolve(runFixMemory(ctx))),
  });
}
