import { posix } from "node:path";
import { readTerraformDirs, type TerraformFile } from "#app/mcp/guardrails/gitTrees";
import {
  changedFilesSinceRunStart,
  type GuardrailContext,
  isGuardedMode,
  runMode,
  runStartSha,
  UPDATE_DEPENDENCIES_MODE,
} from "#app/mcp/guardrails/paths";
import { isReplaceAllowed, isTerraformSource } from "#app/mcp/guardrails/terraformGates";
import {
  downgradesVersion,
  hasUpperBoundCap,
  upperBoundChange,
} from "#app/mcp/guardrails/versionCaps";
import { parseResourcesWithArgs } from "#app/mcp/terraform/refactor/resources";
import { maskNonCode, parseBlocks, parseModuleBlocks, topLevelEntries } from "#app/scan/index";
import { log } from "#app/utils/cli";

/** one provider requirement or module call, as a directory declares it */
export interface Declaration {
  kind: "provider" | "module";
  name: string;
  source: string | null;
  version: string | null;
}

export interface LoosenedBound extends Declaration {
  dir: string;
  after: string | null;
  reason: "loosened" | "unreadable" | "removed";
}

/** the text of a value that is one plain string literal, else null */
function stringLiteral(value: string): string | null {
  return /^"([^"\\]*)"$/.exec(value.trim())?.[1] ?? null;
}

/** every `required_providers` entry and `module` call in one file, each declaration on its own */
export function declarationsOf(hcl: string): Declaration[] {
  const out: Declaration[] = [];
  for (const block of parseBlocks(hcl, ["terraform"])) {
    for (const entry of topLevelEntries(block.body)) {
      if (entry.kind !== "block" || entry.name !== "required_providers" || !entry.value) continue;
      for (const provider of topLevelEntries(entry.value)) {
        if (provider.kind !== "attr" || provider.value === null) continue;
        // comments blanked first, then the object read attribute by attribute: a commented-out
        // `version = "…"` is not the constraint
        const value = maskNonCode(provider.value).trim();
        const legacy = stringLiteral(value);
        const inner = /^\{([\s\S]*)\}$/.exec(value)?.[1];
        const attrs = new Map(
          inner === undefined
            ? []
            : topLevelEntries(inner).flatMap((a) =>
                a.kind === "attr" && a.value !== null
                  ? [[a.name, stringLiteral(a.value)] as const]
                  : [],
              ),
        );
        out.push({
          kind: "provider",
          name: provider.name,
          source: legacy !== null ? null : (attrs.get("source") ?? null),
          version: legacy ?? attrs.get("version") ?? null,
        });
      }
    }
  }
  for (const call of parseModuleBlocks(hcl)) {
    out.push({ kind: "module", name: call.name, source: call.source, version: call.version });
  }
  return out;
}

/** does this file still use the provider `name`: a resource, data source or provider block of it, or a `provider =` pointing at it */
function usesProvider(text: string, name: string): boolean {
  // comments and heredoc bodies blanked: a commented-out resource or `provider =` is not a use
  const hcl = maskNonCode(text);
  const prefixes = new Set([name, name.split("-")[0] ?? name]);
  const prefixOf = (type: string) => type.split("_")[0] ?? type;
  if (parseResourcesWithArgs(hcl).some((r) => prefixes.has(prefixOf(r.type)))) return true;
  if (parseBlocks(hcl, ["data"]).some((b) => prefixes.has(prefixOf(b.labels[0] ?? ""))))
    return true;
  if (parseBlocks(hcl, ["provider"]).some((b) => b.labels[0] === name)) return true;
  const escaped = name.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  return new RegExp(`\\bprovider\\s*=\\s*${escaped}\\b`).test(hcl);
}

/**
 * Upper bounds the head tree does not keep. Both trees are the full Terraform text of each
 * directory (a directory is a root with its own state and its own constraints), keyed by
 * directory. Every declaration in a directory is compared, and a constraint is never matched
 * with the same name in another directory: a cap here is not kept by a cap there.
 *
 * - the same name, or (for a rename) the same source under a name the base never used here, is
 *   compared with `upperBoundChange`;
 * - a provider entry that is gone while the directory still uses the provider counts as loosened;
 *   a provider or module nothing uses any more is simply removed;
 * - a directory that is gone entirely is compared with the directories that appeared (a root moved
 *   with its cap intact passes; one moved with the cap loosened does not).
 */
export function findLoosenedBounds(
  base: ReadonlyMap<string, readonly string[]>,
  head: ReadonlyMap<string, readonly string[]>,
): LoosenedBound[] {
  const out: LoosenedBound[] = [];
  const newDirs = [...head.keys()].filter((d) => !base.has(d));
  for (const [dir, baseTexts] of base) {
    const baseDecls = baseTexts.flatMap(declarationsOf);
    const capped = baseDecls.filter((d) => d.version !== null && hasUpperBoundCap(d.version));
    if (capped.length === 0) continue;
    const headTexts = head.get(dir);
    const headDecls =
      headTexts === undefined
        ? newDirs.flatMap((d) => (head.get(d) ?? []).flatMap(declarationsOf))
        : headTexts.flatMap(declarationsOf);
    const baseNames = new Set(baseDecls.map((d) => `${d.kind}:${d.name}`));
    for (const e of capped) {
      const named = headDecls.filter((d) => d.kind === e.kind && d.name === e.name);
      const renamed = headDecls.filter(
        (d) =>
          d.kind === e.kind &&
          e.source !== null &&
          d.source === e.source &&
          !baseNames.has(`${d.kind}:${d.name}`),
      );
      // a vanished directory has no declaration of its own: its counterparts are the new directories'
      const candidates = named.length > 0 ? named : renamed;
      if (candidates.length === 0) {
        if (
          headTexts !== undefined &&
          e.kind === "provider" &&
          headTexts.some((t) => usesProvider(t, e.name))
        ) {
          out.push({ ...e, dir, after: null, reason: "removed" });
        }
        continue;
      }
      for (const c of candidates) {
        const change = upperBoundChange(e.version, c.version);
        if (change) out.push({ ...e, dir, after: c.version, reason: change });
      }
    }
  }
  return out;
}

/**
 * Providers and modules whose new constraint admits only versions older than the old one did,
 * compared by name within one directory.
 */
function findDowngrades(
  base: ReadonlyMap<string, readonly string[]>,
  head: ReadonlyMap<string, readonly string[]>,
): (Declaration & { dir: string; after: string })[] {
  return [...base].flatMap(([dir, texts]) => {
    const now = (head.get(dir) ?? []).flatMap(declarationsOf);
    return texts
      .flatMap(declarationsOf)
      .flatMap((was) =>
        now.flatMap((d) =>
          d.kind === was.kind &&
          d.name === was.name &&
          d.version !== null &&
          downgradesVersion(was.version, d.version)
            ? [{ ...was, dir, after: d.version }]
            : [],
        ),
      );
  });
}

const textsOf = (dirs: Map<string, TerraformFile[]>) =>
  new Map([...dirs].map(([dir, files]) => [dir, files.map((f) => f.hcl)] as const));

/**
 * Block a push that loosens an existing upper bound (`< 5.16.0`) on a provider or module version.
 * Import writes such a cap on a release whose generated configuration Terraform rejects, and a
 * bump that rewrites it, deletes the entry while the provider is still used, or pins what the cap
 * excluded, walks back into it. `allow_major_upgrade` naming the dependency (by name, source or
 * glob) is the operator's explicit request to upgrade it, and lifts the check for that dependency.
 * UpdateDependencies is also refused a downgrade: it raises versions, and an older release brings
 * back what has been fixed since.
 *
 * Derived from git at both refs, so it cannot be skipped by not calling a tool. No-op outside a
 * guarded mode.
 */
export function assertNoLoosenedUpperBound(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  const base = runStartSha(ctx);
  if (!base) return;
  const changedFiles = changedFilesSinceRunStart(ctx).filter(isTerraformSource);
  if (changedFiles.length === 0) return;
  const dirs = [...new Set(changedFiles.map((f) => posix.dirname(f)))].sort();
  const changed = new Set(changedFiles);

  const before = readTerraformDirs(base, dirs, changed);
  const after = readTerraformDirs("HEAD", dirs, changed);
  const unreadable = [...new Set([...before.unreadable, ...after.unreadable])].sort();
  if (unreadable.length > 0) {
    throw new Error(
      `push blocked (Terraform-only guardrail): ${unreadable.join(", ")} could not be read as a Terraform ` +
        "configuration, so the version bounds in it cannot be checked. Fix the file, or revert it.",
    );
  }

  const allow = ctx.payload.allowMajorUpgrade ?? [];
  const allowed = (c: Declaration) =>
    isReplaceAllowed(c.name, allow) || (c.source !== null && isReplaceAllowed(c.source, allow));
  const baseTexts = textsOf(before.dirs);
  const headTexts = textsOf(after.dirs);
  if (runMode(ctx) === UPDATE_DEPENDENCIES_MODE) {
    const lowered = findDowngrades(baseTexts, headTexts).filter((c) => !allowed(c));
    if (lowered.length > 0) {
      throw new Error(
        `push blocked (Terraform-only guardrail): a dependency update LOWERS ${lowered.length} ` +
          "version constraint(s) to releases older than the ones in use. Keep the current version, " +
          "or, if going back is genuinely intended, set the `allow_major_upgrade` input to include " +
          `the name or source:\n${lowered
            .map((c) => `  - ${c.dir}: ${c.kind} ${c.name}: '${c.version}' → '${c.after}'`)
            .join("\n")}`,
      );
    }
  }
  const loosened = findLoosenedBounds(baseTexts, headTexts).filter((c) => !allowed(c));
  if (loosened.length === 0) {
    log.info("» upper-bound guardrail ok (no existing version cap was loosened)");
    return;
  }

  const describe = (c: LoosenedBound) => {
    const what = `${c.kind} ${c.name}${c.source ? ` (${c.source})` : ""}`;
    if (c.reason === "removed") {
      return `  - ${c.dir}: ${what}: '${c.version}' was removed from required_providers while the directory still uses the provider`;
    }
    const now = c.after ?? "(removed)";
    return c.reason === "unreadable"
      ? `  - ${c.dir}: ${what}: '${c.version}' → '${now}' (a constraint could not be read, so the bound cannot be shown to be kept)`
      : `  - ${c.dir}: ${what}: '${c.version}' → '${now}'`;
  };
  throw new Error(
    `push blocked (Terraform-only guardrail): this change LOOSENS ${loosened.length} existing upper ` +
      "bound(s) on a version constraint, so a release the bound was written to keep out can be " +
      "installed. Keep the bound (a new floor or the same cap is fine), or, if upgrading the " +
      "dependency past it is genuinely intended, set the `allow_major_upgrade` input to include " +
      `the name or source:\n${loosened.map(describe).join("\n")}`,
  );
}
