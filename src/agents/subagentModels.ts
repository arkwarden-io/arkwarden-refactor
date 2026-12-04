import { modelAliases } from "@arkwarden/models/catalog";

/**
 * Derive a cheaper subagent model override from the orchestrator's resolved
 * model spec.
 *
 * This is a pure registry lookup: every alias in `action/models.ts` declares
 * its own `subagentModel` (alias key in the same provider). At runtime we
 * reverse-lookup the orchestrator's resolved slug to find the alias that
 * produced it, follow the `subagentModel` pointer, and return the target
 * alias's resolve.
 *
 * Returns `{ reviewer: undefined }` when the orchestrator's alias has no
 * `subagentModel` (e.g. it's already at a sufficiently cheap tier, or its
 * provider doesn't have a clean cheaper-but-capable sibling). See models.ts
 * for the wiring + per-provider rationale.
 */
export function deriveSubagentModels(orchestratorSpec: string | undefined): {
  reviewer: string | undefined;
} {
  if (!orchestratorSpec) return { reviewer: undefined };

  // Reverse-lookup. The same resolve string appears in only one alias
  // (within its provider), so first match wins.
  for (const source of modelAliases) {
    if (source.resolve !== orchestratorSpec) continue;
    if (!source.subagentModel) return { reviewer: undefined };
    const target = modelAliases.find((a) => a.slug === source.subagentModel);
    if (!target) return { reviewer: undefined };
    return { reviewer: target.resolve };
  }

  return { reviewer: undefined };
}
