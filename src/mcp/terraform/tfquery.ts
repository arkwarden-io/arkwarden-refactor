/**
 * `*.tfquery.hcl` — Terraform 1.14 query files, read as DISCOVERY INPUT ONLY.
 *
 * A query file holds `list` blocks that ask a provider "what already exists out
 * there?", and `terraform query -generate-config-out` turns the answers into
 * importable configuration. That makes it a genuinely useful inventory signal:
 * it tells you which parts of an estate the team knows are unmanaged and intends
 * to adopt, which is exactly the coverage question a compliance report should be
 * able to speak to.
 *
 * THE HARD RULE, AND WHY IT IS ARCHITECTURAL RATHER THAN A CONVENTION.
 * Query results must never reach remediation. A `list` block describes resources
 * that are NOT under Terraform management, so "fixing" one would mean writing
 * configuration for infrastructure nobody has adopted yet — the engine would be
 * inventing managed resources out of a search result, and the ✗→✓ proof machinery
 * has nothing to prove against because there is no prior finding to clear.
 *
 * Three independent things enforce that, so no single mistake is enough:
 *   1. this module produces an INVENTORY type, not `Concern[]`. There is no code
 *      path from a query file to a finding, because the function that would do it
 *      does not exist;
 *   2. `.tfquery.hcl` is not a `.tf`, so `isTerraformFile` is false and
 *      `buildConcernResult` — the single chokepoint every fixer-feeding surface
 *      routes through — would drop such a concern even if one were fabricated;
 *   3. `.tfquery.hcl` matches neither of the `DEFAULT_ALLOWED_PATHS` globs
 *      (`*.tf`, `*.tfvars`), so the push guardrail refuses to write one.
 *
 * `tfquery.test.ts` asserts all three, so the rule survives a future refactor
 * that forgets why it existed.
 *
 * Pure except `collectQueryInventory`, which reads the tree.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { walkFilesBySuffix } from "#app/mcp/modules";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { parseBlocks, stripTrailingComment, topLevelAssignments } from "#app/mcp/terraform/hcl";
import { log } from "#app/utils/cli";

/** The extension Terraform reserves for query configuration. */
export const TFQUERY_SUFFIX = ".tfquery.hcl";

/** True for a path Terraform would execute as a query configuration. */
export function isQueryFile(path: string): boolean {
  return path.toLowerCase().endsWith(TFQUERY_SUFFIX);
}

/** One `list "<type>" "<name>" { … }` block — a declared intent to discover
 *  unmanaged resources of that type. */
export interface QueryListBlock {
  /** the resource type being searched for, e.g. `google_compute_instance`. */
  resourceType: string;
  /** the query's local name, unique within the directory. */
  name: string;
  /** the `provider` argument as written — which provider configuration is
   *  queried. Null when absent (Terraform requires it; we report, not validate). */
  provider: string | null;
  /** the `limit` as written, or null when defaulted (Terraform's default is 100). */
  limit: string | null;
  /** whether the block asks for full resource bodies (`include_resource`). */
  includeResource: boolean;
  /** 1-based line of the block header. */
  line: number;
}

export interface QueryFileInventory {
  file: string;
  lists: QueryListBlock[];
}

/** Parse one query file's `list` blocks. Pure. */
export function parseQueryFile(hcl: string): QueryListBlock[] {
  return parseBlocks(hcl, ["list"]).map((block) => {
    const args = topLevelAssignments(block.body);
    const value = (key: string): string | null => {
      const found = args.find((a) => a.name === key);
      return found ? stripTrailingComment(found.value) : null;
    };
    return {
      resourceType: block.labels[0] ?? "",
      name: block.labels[1] ?? "",
      provider: value("provider"),
      limit: value("limit"),
      includeResource: value("include_resource") === "true",
      line: block.line,
    };
  });
}

export interface QueryInventory {
  files: QueryFileInventory[];
  /** total `list` blocks across the tree. */
  total: number;
  /** distinct resource types being searched for, sorted. */
  resourceTypes: string[];
}

/**
 * Every query file under `cwd` and the `list` blocks it declares.
 *
 * Returns an inventory, never findings — see the module note. An unreadable file
 * is skipped rather than reported: a query file we cannot read is a gap in the
 * inventory, and inventing an entry for it would be worse than a shorter list.
 */
export function collectQueryInventory(cwd: string): QueryInventory {
  const files: QueryFileInventory[] = [];
  const types = new Set<string>();
  let total = 0;
  for (const rel of walkFilesBySuffix(cwd, TFQUERY_SUFFIX)) {
    let text: string;
    try {
      text = readFileSync(join(cwd, rel), "utf8");
    } catch {
      continue;
    }
    const lists = parseQueryFile(text);
    if (lists.length === 0) continue;
    total += lists.length;
    for (const l of lists) if (l.resourceType) types.add(l.resourceType);
    files.push({ file: rel.replace(/\\/g, "/"), lists });
  }
  return { files, total, resourceTypes: [...types].sort() };
}

// --- the tool -----------------------------------------------------------------

export const TerraformQueryInventoryParams = type({});

export function TerraformQueryInventoryTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_query_inventory",
    description:
      "Inventory the repo's Terraform QUERY files (`*.tfquery.hcl`, Terraform 1.14 `list` blocks) — the " +
      "declared intent to discover infrastructure that is NOT yet under Terraform management. Returns, per " +
      "file, each `list` block's resource type, local name, `provider`, `limit` and `include_resource`, plus " +
      "the distinct resource types across the tree. READ-ONLY DISCOVERY INPUT: use it to describe management " +
      'coverage in an assessment ("the team is adopting N unmanaged resource types"). It NEVER produces ' +
      "findings and its results must NEVER drive remediation — a `list` block describes resources nobody has " +
      "adopted yet, so writing configuration from one would invent managed infrastructure. Query files are " +
      "not `*.tf`, so the push guardrail refuses to write them and the fix loop drops them regardless.",
    parameters: TerraformQueryInventoryParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const inventory = collectQueryInventory(cwd);
      log.info(
        `» terraform_query_inventory: ${inventory.total} list block(s) across ${inventory.files.length} query file(s)`,
      );
      return toolOk({
        ...inventory,
        note:
          inventory.total === 0
            ? "no *.tfquery.hcl files found — nothing declared as pending discovery"
            : "read-only discovery input: report it as management-coverage context, never as findings and never as remediation input",
      });
    }),
  });
}
