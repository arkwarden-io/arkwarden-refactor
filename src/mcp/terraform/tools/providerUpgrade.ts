import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { loadProvidersSchema } from "#app/mcp/providerSchema";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { collectProviderRequirements, collectResourceArguments } from "#app/mcp/terraform/scanners";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import {
  BUILTIN_TRANSFORM_PACKS,
  indexProvenTransforms,
  isPureRename,
  matchTransforms,
  packsForRequirements,
  type SchemaLookup,
  type TransformMatch,
  type TransformPack,
} from "#app/mcp/terraform/transformPacks";

export const TerraformProviderUpgradeParams = type({});

/**
 * Provider-upgrade transform detection.
 *
 * Reads the pinned provider majors, selects the built-in packs that apply, and
 * reports every codified breaking change that this configuration actually
 * contains — with the file it is in and, crucially, whether it can be applied
 * unattended.
 *
 * Read-only. It edits nothing, plans nothing and pushes nothing.
 */

/** Bound the tool result: a repo pinning an old major can match hundreds of
 *  sites, and a prompt is not a report. Truncation is always stated. */
const MAX_REPORTED = 60;

/**
 * Bind the installed provider schema to the pure matcher's lookup seam.
 *
 * Degrades honestly: when the schema can't be loaded (terraform absent, or the
 * directory was never init-ed) every entry lands as `unverified` rather than
 * being presented as corroborated. A pack claim nobody could check must not read
 * the same as one that was checked.
 */
function schemaLookupFor(cwd: string): SchemaLookup {
  const schema = loadProvidersSchema(cwd);
  if (!schema) return () => null;
  return (resourceType: string) => {
    const entry = schema.get(resourceType);
    if (!entry) return null;
    return new Set([...entry.attributes, ...entry.blocks]);
  };
}

interface PackResult {
  pack: TransformPack;
  matches: TransformMatch[];
}

export function runProviderUpgrade(ctx: LocalToolContext) {
  const cwd = ctx.payload.cwd ?? process.cwd();
  const requirements = collectProviderRequirements(cwd);
  const packs = packsForRequirements(BUILTIN_TRANSFORM_PACKS, requirements);

  const pinned = requirements
    .filter((r) => r.major !== null)
    .map((r) => ({ provider: r.name, major: r.major, constraint: r.version }));

  if (packs.length === 0) {
    // Clear any earlier detection. The natural way to reach this branch is the
    // agent bumping the pin and re-running to check its work: without this, the
    // session still holds the PRE-edit intent and match set, and a later plan
    // would sign a `plan-proven` verdict over the full original transform list
    // — including ones the agent deliberately deferred.
    const stale = scanSessionOf(ctx.toolState);
    delete stale.upgradeIntent;
    delete stale.transformMatches;
    delete stale.planFollowedUpgradeDetection;
    return toolOk({
      applicable: false,
      pinned_providers: pinned,
      transforms: [],
      note:
        "No transform pack applies. A pack is selected only when a provider's pinned LOWER-BOUND major " +
        "matches the major the pack migrates FROM; an unpinned provider matches nothing, because guessing " +
        "which major it resolves to is how you get handed a migration you don't need. Packs available: " +
        `${BUILTIN_TRANSFORM_PACKS.map((p) => `${p.provider} v${p.from_major}→v${p.to_major}`).join(", ")}.`,
    });
  }

  const resources = collectResourceArguments(cwd);
  const lookup = schemaLookupFor(cwd);
  const results: PackResult[] = packs.map((pack) => ({
    pack,
    matches: matchTransforms(pack, resources, lookup),
  }));

  const session = scanSessionOf(ctx.toolState);
  const fleet = indexProvenTransforms(session.provenTransformLibrary ?? []);
  const allMatches = results.flatMap((r) => r.matches);
  session.transformMatches = allMatches;

  // The intent is recorded for the FIRST applicable pack. A repo mid-upgrade on
  // two providers at once is possible but is not a thing to encourage, and an
  // evidence statement that averaged two providers' verdicts would be unreadable.
  const primary = results[0];
  if (primary) {
    const ids = [...new Set(primary.matches.map((m) => m.entry.id))].sort();
    session.upgradeIntent = {
      provider: primary.pack.provider,
      from_major: primary.pack.from_major,
      to_major: primary.pack.to_major,
      pack_version: primary.pack.version,
      pack_source: primary.pack.source,
      pack_exhaustive: primary.pack.exhaustive,
      transform_ids: ids,
      needing_human: new Set(primary.matches.filter((m) => m.needs_human).map((m) => m.entry.id))
        .size,
    };
  }

  const needsHuman = allMatches.filter((m) => m.needs_human);
  // Sort needs-human first, THEN truncate. Match order is pack-entry order, so
  // a zone with 200 renamed DNS records would otherwise fill every slot and
  // push the four state-moving transforms off the end — leaving the agent told
  // "4 transforms move state, name them in the PR body" with no way to know
  // which four. The dangerous ones are exactly the ones that must survive a cut.
  const reported = [...allMatches]
    .sort((a, b) => Number(b.needs_human) - Number(a.needs_human))
    .slice(0, MAX_REPORTED);

  return toolOk({
    applicable: true,
    pinned_providers: pinned,
    packs: results.map((r) => ({
      provider: r.pack.provider,
      from_major: r.pack.from_major,
      to_major: r.pack.to_major,
      pack_version: r.pack.version,
      source: r.pack.source,
      exhaustive: r.pack.exhaustive,
      ...(r.pack.official_tool ? { official_tool: r.pack.official_tool } : {}),
      matched: r.matches.length,
    })),
    // Sites, not transforms: one entry firing on twelve resources is twelve
    // matches. The signed bundle's `transforms_detected` counts DEDUPED entry
    // ids, so the two are named differently rather than disagreeing under one
    // name — for a big repo they differ by an order of magnitude.
    matched_sites: allMatches.length,
    transforms_detected: new Set(allMatches.map((m) => m.entry.id)).size,
    transforms_needing_human: new Set(needsHuman.map((m) => m.entry.id)).size,
    transforms: reported.map((m) => {
      const proven = fleet.get(m.entry.id);
      return {
        id: m.entry.id,
        kind: m.entry.kind,
        ...(m.entry.resource_type ? { resource_type: m.entry.resource_type } : {}),
        from: m.entry.from,
        ...(m.entry.to ? { to: m.entry.to } : {}),
        ...(m.file ? { file: m.file } : {}),
        ...(m.resource_name ? { resource_name: m.resource_name } : {}),
        confidence: m.confidence,
        schema_agreement: m.schema_agreement,
        state_move: m.entry.state_move,
        // `kind` describes how the IDENTIFIER moves and says nothing about the
        // value, so `argument_renamed` alone is not "safe to rename" (#13h(c)).
        // Emitted on every row rather than only where it is false: a field that
        // appears only sometimes is one a reader learns to stop looking for.
        pure_rename: isPureRename(m.entry),
        needs_human: m.needs_human,
        ...(m.needs_human_reason ? { needs_human_reason: m.needs_human_reason } : {}),
        ...(m.entry.value_change ? { value_change: m.entry.value_change } : {}),
        note: m.entry.note,
        // fleet reuse: counters only, never another repo's config.
        ...(proven?.times_proven ? { fleet_times_proven: proven.times_proven } : {}),
        ...(proven?.repos_count ? { fleet_repos_count: proven.repos_count } : {}),
      };
    }),
    ...(allMatches.length > MAX_REPORTED
      ? {
          truncated: `showing ${MAX_REPORTED} of ${allMatches.length} matched sites, needs-human first — fix these, re-run, and the rest will surface.`,
        }
      : {}),
    note: buildNote(results, new Set(needsHuman.map((m) => m.entry.id)).size),
  });
}

function buildNote(results: PackResult[], needsHuman: number): string {
  const parts: string[] = [];
  const tool = results.find((r) => r.pack.official_tool)?.pack.official_tool;
  if (tool) {
    parts.push(
      `The provider vendor ships its own migration tool for this upgrade — ${tool}. Run it FIRST and review its diff; these entries are for judging what it produced, not for redoing its work.`,
    );
  }
  if (needsHuman > 0) {
    parts.push(
      `${needsHuman} transform(s) MOVE STATE, force replacement, or need the VALUE changed and not just the name. Do not apply them autonomously: the first two destroy and recreate live resources, and the third is worse for being silent — it parses, validates and plans clean while meaning something else. Split them into a separate PR, label it \`needs-human\`, and say in the body exactly which resources are affected.`,
    );
  }
  parts.push(
    "A pack entry is a LEAD, not a patch. Apply the edit yourself, then prove it: `terraform_validate` (its `unknown_arguments` reads the installed schema and is the authoritative check for anything this pack missed — the packs are explicitly not exhaustive), then `terraform_plan`. An entry marked `unverified` was NOT corroborated by the installed provider schema — treat it as a hint to check, never as fact.",
  );
  return parts.join(" ");
}

// derived from the registry so a new pack can't be shipped invisible to the
// model reading this description (aws v5→v6 and google v6→v7 once were).
const PACK_LIST = BUILTIN_TRANSFORM_PACKS.map(
  (p) => `${p.provider} v${p.from_major}→v${p.to_major}`,
).join(", ");

export function TerraformProviderUpgradeTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_provider_upgrade",
    description:
      "Codified provider-major migrations (transform packs). Reads the pinned provider majors from " +
      `\`required_providers\`, selects the built-in pack for that major boundary (${PACK_LIST}), ` +
      "and reports every documented breaking change this configuration actually " +
      "contains: renamed and removed arguments, removed resource types, newly-required arguments, and " +
      "provider-block changes — each with the file it is in. Call it BEFORE editing when raising a " +
      "provider major. Two things it tells you that nothing else does: which changes MOVE STATE (those " +
      "destroy and recreate live resources unless a human runs `state rm` + `import`, and must never be " +
      "applied autonomously), and which changes are NOT pure renames (a value that must be inverted or " +
      "retyped). Entries are cross-checked against the INSTALLED provider schema; one the schema does not " +
      "corroborate is returned as `unverified`. Packs are not exhaustive — `terraform_validate`'s " +
      "`unknown_arguments` remains the authoritative completeness check. Read-only.",
    parameters: TerraformProviderUpgradeParams,
    execute: execute(() => Promise.resolve(runProviderUpgrade(ctx))),
  });
}
