/**
 * The VALUE half of a refactor proof: did each relocated argument keep the value
 * it had?
 *
 * [[equivalence]] compares argument NAMES and never values, for a good reason —
 * the names are what survives being moved behind a module boundary, and a static
 * read cannot evaluate an expression. That reading is exactly right for a b.3
 * extraction whose arguments move verbatim. It is a HOLE the moment the refactor
 * PARAMETERISES those arguments, which is what consolidating N environments onto
 * one shared module does to every value that differs between them:
 *
 *   before   env/dev/main.tf    bucket = "acme-dev-logs"
 *            env/prod/main.tf   bucket = "acme-prod-logs"
 *   after    modules/logging/   bucket = var.bucket
 *            env/dev/main.tf    module "logging" { bucket = "acme-prod-logs" }   ← swapped
 *            env/prod/main.tf   module "logging" { bucket = "acme-dev-logs"  }   ← swapped
 *
 * Every existing gate passes that tree. The resource set is identical, the
 * argument names are identical, the `moved {}` blocks are complete, `terraform
 * validate` is clean, and — because both roots still declare exactly one bucket
 * each — so is a plan. The apply destroys prod.
 *
 * WHAT THIS DOES, AND ONLY THIS. For an argument whose after-value is a single
 * bare `var.<X>`, it follows `X` back UP the call chain to the value written at
 * the call site, and compares that against the before-value as TEXT. Both sides
 * are then expressions in the SAME root's scope, so `var.bucket_name` on one
 * side and `var.bucket_name` on the other really are the same value — which is
 * why the walk stops the moment it reaches the root and never tries to resolve a
 * root variable further. Nothing is evaluated, here or anywhere else in the
 * proof.
 *
 * AND WHAT IT REFUSES TO SAY. `null` is NOT CHECKED and is used freely: an
 * after-value that is not a bare `var.<X>`, an input the call site does not set
 * and the module does not default, a module whose directory does not resolve. A
 * mismatch is only ever reported when both sides were actually read — the trade
 * is missed instances, never false ones.
 *
 * Pure: two already-read trees and the relocations in, findings out.
 */

import { posix } from "node:path";
import { isStringLiteral, parseBlocks, topLevelEntries } from "#app/mcp/terraform/hcl";
import { addressKey, moduleHops, normaliseAddress } from "#app/mcp/terraform/refactor/addresses";
import type { MovedBlock } from "#app/mcp/terraform/refactor/movedBlocks";
import type { SourceFile } from "#app/mcp/terraform/tree";

export interface ValueSubstitution {
  /** the root the relocation happened in. */
  root: string;
  /** the BEFORE address, as `expected_moves` spells it. */
  resource: string;
  argument: string;
  /** the value the argument had before the refactor, in the root's scope. */
  before: string;
  /** the value written on the relocated resource — typically `var.<X>`. */
  after: string;
  /** what `after` resolves to AT THE CALL SITE, i.e. back in the root's scope.
   *  `null` means NOT CHECKED — see `not_checked` for which case. */
  after_resolved: string | null;
  /** `true`/`false` only when both sides were read; `null` = NOT CHECKED. */
  match: boolean | null;
  /** why this argument was not checked, or null when it was. */
  not_checked: string | null;
}

export interface SubstitutionResult {
  /** every argument considered, checked or not. `null` means the question did
   *  not arise: no relocation put a resource inside a module call, so there was
   *  no parameter substitution to verify. Distinct from `[]`, which means
   *  relocations were examined and none had a comparable argument. */
  value_substitutions: ValueSubstitution[] | null;
  /** the established mismatches — the subset with `match: false`. A non-empty
   *  list is a violation, not a warning. */
  value_mismatches: ValueSubstitution[];
  reasons: string[];
}

const NOT_APPLICABLE: SubstitutionResult = {
  value_substitutions: null,
  value_mismatches: [],
  reasons: [],
};

/** whitespace-normalised comparison text. Two spellings of one value read as
 *  equal; two different values never do. Never evaluated. */
function normaliseValue(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/** a single bare `var.<name>` and nothing else — the one substitution shape this
 *  check follows. `"${var.x}-suffix"` deliberately does not match: resolving it
 *  would mean evaluating a template. */
const BARE_VAR = /^var\.([A-Za-z_][A-Za-z0-9_-]*)$/;

// --- the tree, indexed by directory ------------------------------------------

interface ModuleCallIndex {
  /** repo-relative posix dir the source resolves to, or null when it does not
   *  resolve (a registry module, or a git module nothing fetched). */
  dir: string | null;
  /** input name → raw value, whitespace-normalised. */
  inputs: Map<string, string>;
}

interface DirIndex {
  /** `<type>.<name>` → argument → raw value. */
  resources: Map<string, Map<string, string>>;
  /** call name → the call. */
  calls: Map<string, ModuleCallIndex>;
  /** variable name → its `default`, or null when it declares none. */
  variables: Map<string, string | null>;
}

function emptyDir(): DirIndex {
  return { resources: new Map(), calls: new Map(), variables: new Map() };
}

/** raw top-level attribute values of a block body, whitespace-normalised.
 *  Nested blocks and `dynamic` blocks have no single value to compare and are
 *  skipped; so is a value that did not parse to a close. */
function attributeValues(body: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of topLevelEntries(body)) {
    if (entry.kind !== "attr" || entry.value === null || !entry.complete) continue;
    out.set(entry.name, normaliseValue(entry.value));
  }
  return out;
}

/** the `source` of a module call as a resolved directory, or null. LOCAL paths
 *  always resolve; a git source resolves only through the content `terraform
 *  init` already fetched, matched on the verbatim source string exactly as
 *  [[attributeAddresses]] matches it. */
function callTargetDir(
  callerDir: string,
  source: string | undefined,
  fetchedBySource: Map<string, string> | undefined,
): string | null {
  if (source === undefined) return null;
  const literal = isStringLiteral(source) ? source.slice(1, -1) : null;
  if (literal === null) return null;
  if (literal.startsWith("./") || literal.startsWith("../")) {
    return posix.normalize(posix.join(callerDir, literal)).replace(/\/+$/, "");
  }
  return fetchedBySource?.get(literal) ?? null;
}

function indexTree(
  files: readonly SourceFile[],
  fetchedBySource: Map<string, string> | undefined,
): Map<string, DirIndex> {
  const byDir = new Map<string, DirIndex>();
  for (const file of files) {
    const dir = posix.dirname(file.path);
    let index = byDir.get(dir);
    if (!index) {
      index = emptyDir();
      byDir.set(dir, index);
    }
    for (const block of parseBlocks(file.hcl, ["resource", "module", "variable"])) {
      if (block.keyword === "resource") {
        const [type, name] = block.labels;
        if (!type || !name) continue;
        index.resources.set(`${type}.${name}`, attributeValues(block.body));
        continue;
      }
      if (block.keyword === "module") {
        const [name] = block.labels;
        if (!name) continue;
        const inputs = attributeValues(block.body);
        index.calls.set(name, {
          dir: callTargetDir(dir, inputs.get("source"), fetchedBySource),
          inputs,
        });
        continue;
      }
      const [name] = block.labels;
      if (!name) continue;
      index.variables.set(name, attributeValues(block.body).get("default") ?? null);
    }
  }
  return byDir;
}

/** walk a chain of module call names from `root`, returning the directory each
 *  level lives in — index 0 is the root itself. Stops (returns null) at the
 *  first hop that does not resolve. */
function chainDirs(
  tree: ReadonlyMap<string, DirIndex>,
  root: string,
  hops: readonly string[],
): string[] | null {
  const dirs = [root];
  for (const hop of hops) {
    const call = tree.get(dirs[dirs.length - 1] as string)?.calls.get(hop);
    if (!call?.dir) return null;
    dirs.push(call.dir);
  }
  return dirs;
}

/**
 * Resolve a module variable back to the expression written for it in the ROOT.
 *
 * Walks the call chain outward, one level per iteration. At each level the value
 * comes from the call site's own input; when the call site is the root, that
 * expression IS the root-scoped answer and the walk stops — resolving a root
 * `var.x` further would mean guessing at `terraform.tfvars`, a `-var` flag or an
 * environment variable, none of which the tree carries. An input the call site
 * omits falls back to the module's own `default`, which Terraform requires to be
 * a constant, so it needs no scope.
 *
 * Only a bare `var.<x>` continues the walk past an intermediate level: every
 * other expression there belongs to that module's scope and cannot be compared
 * with a root-scoped value at all.
 */
function resolveToRootScope(
  tree: ReadonlyMap<string, DirIndex>,
  dirs: readonly string[],
  hops: readonly string[],
  variable: string,
): { value: string } | { reason: string } {
  let name = variable;
  for (let level = dirs.length - 1; level >= 1; level--) {
    // the call at this level is named by the hop that produced it — looked up by
    // NAME rather than by target directory, since one root calling the same
    // module twice has two calls with one dir and different inputs.
    const call = tree.get(dirs[level - 1] as string)?.calls.get(hops[level - 1] as string);
    const written = call?.inputs.get(name);
    if (written === undefined) {
      const fallback = tree.get(dirs[level] as string)?.variables.get(name);
      if (fallback === undefined || fallback === null) {
        return {
          reason: `the module input \`${name}\` is not set at the call site and the module declares no default`,
        };
      }
      return { value: fallback };
    }
    if (level === 1) return { value: written };
    // MID-CHAIN, the walk may only continue through another bare `var.<x>`.
    // Anything else — `"${var.x}"`, `local.y`, a literal-with-suffix — is written
    // in the scope of an INTERMEDIATE module, not the root's, so returning it
    // would compare two expressions from different scopes: textually equal ones
    // would report a false match, and textually different ones a false mismatch.
    // Both contradict this module's contract, so the chain stops NOT CHECKED.
    const inner = BARE_VAR.exec(written);
    if (inner?.[1] === undefined) {
      return {
        reason:
          `the input \`${name}\` is set to \`${written}\` at an intermediate module call, whose scope ` +
          "is not the root's — resolving it further would mean evaluating it",
      };
    }
    name = inner[1];
  }
  return { reason: "the relocation crosses no module call" };
}

// --- the check ----------------------------------------------------------------

/**
 * Verify that every relocated argument's value survived being parameterised.
 *
 * `moves` is `computeEquivalence`'s `expected_moves` — the authoritative set of
 * relocations, so this check and the proof it augments always speak about the
 * same pairs.
 */
export function verifyParameterSubstitution(
  beforeFiles: readonly SourceFile[],
  afterFiles: readonly SourceFile[],
  moves: readonly MovedBlock[],
  opts: { fetchedBySource?: Map<string, string> } = {},
): SubstitutionResult {
  // only relocations that put a resource INSIDE a module call parameterise
  // anything; a rename within one directory moves values verbatim or not at all.
  const relevant = moves.filter((mv) => moduleHops(mv.to).length > moduleHops(mv.from).length);
  if (relevant.length === 0) return NOT_APPLICABLE;

  const before = indexTree(beforeFiles, opts.fetchedBySource);
  const after = indexTree(afterFiles, opts.fetchedBySource);

  const substitutions: ValueSubstitution[] = [];
  for (const mv of relevant) {
    // an unqualified block (a single-root tree, or a hand-built one) acts in the
    // repo root, which is how `posix.dirname` spells a top-level file's dir.
    const root = mv.root === undefined || mv.root === "" ? "." : mv.root;
    const fromAddress = normaliseAddress(mv.from);

    const afterHops = moduleHops(mv.to);
    const beforeDirs = chainDirs(before, root, moduleHops(fromAddress));
    const afterDirs = chainDirs(after, root, afterHops);
    const beforeValues = beforeDirs
      ? before.get(beforeDirs[beforeDirs.length - 1] as string)?.resources.get(addressKey(mv.from))
      : undefined;
    const afterValues = afterDirs
      ? after.get(afterDirs[afterDirs.length - 1] as string)?.resources.get(addressKey(mv.to))
      : undefined;
    if (!beforeValues || !afterValues || !afterDirs) {
      substitutions.push({
        root,
        resource: fromAddress,
        argument: "*",
        before: "",
        after: "",
        after_resolved: null,
        match: null,
        not_checked:
          "the resource could not be read on one side — its module source did not resolve (a " +
          "registry module, or a git module nothing fetched), or the block itself was not found there",
      });
      continue;
    }

    for (const [argument, afterRaw] of [...afterValues].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      const beforeRaw = beforeValues.get(argument);
      // an argument present on only one side is argument DRIFT, which
      // `arg_names_equivalent` already establishes. Saying it twice, in
      // different words, would only make the reason list harder to act on.
      if (beforeRaw === undefined) continue;

      const row = (
        after_resolved: string | null,
        match: boolean | null,
        not_checked: string | null,
      ): ValueSubstitution => ({
        root,
        resource: fromAddress,
        argument,
        before: beforeRaw,
        after: afterRaw,
        after_resolved,
        match,
        not_checked,
      });

      const bare = BARE_VAR.exec(afterRaw);
      if (bare?.[1] !== undefined) {
        const resolved = resolveToRootScope(after, afterDirs, afterHops, bare[1]);
        if ("reason" in resolved) {
          substitutions.push(row(null, null, resolved.reason));
          continue;
        }
        substitutions.push(
          row(resolved.value, normaliseValue(resolved.value) === normaliseValue(beforeRaw), null),
        );
        continue;
      }
      if (afterRaw === beforeRaw) {
        // copied verbatim into the module body — no substitution to follow, and
        // the value demonstrably did not change.
        substitutions.push(row(afterRaw, true, null));
        continue;
      }
      if (isStringLiteral(beforeRaw) && isStringLiteral(afterRaw)) {
        // two bare literals that differ is a value change, established without
        // evaluating anything.
        substitutions.push(row(afterRaw, false, null));
        continue;
      }
      substitutions.push(
        row(
          null,
          null,
          "the relocated value is neither a bare `var.<name>` nor a literal, so what it resolves to cannot be established without evaluating it",
        ),
      );
    }
  }

  const mismatches = substitutions.filter((s) => s.match === false);
  const reasons = mismatches.map(
    (s) =>
      `${s.resource}.${s.argument}${s.root === "." ? "" : ` in ${s.root}`}: the value CHANGED — was ` +
      `${s.before}, the refactor resolves it to ${s.after_resolved}. A relocation must carry each ` +
      "root's own value to its own call site; consolidating several roots, that means the value " +
      "written at one member's call site is another member's.",
  );
  return { value_substitutions: substitutions, value_mismatches: mismatches, reasons };
}
