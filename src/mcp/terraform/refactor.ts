/**
 * Refactor equivalence proof (Phase A — the "safe floor").
 *
 * The `refactor` verb relocates resources behind a module boundary and asserts
 * behaviour is unchanged. The PROOF that backs that assertion has two layers:
 *
 *   - the keys-free STATIC proof in this file (no cloud creds): same managed
 *     resource set, identical per-resource argument names, and — the highest-risk
 *     invariant — EVERY relocated address covered by a `moved {}` block, plus
 *     `terraform validate` and `terraform fmt -check` clean. `computeEquivalence`
 *     hard-fails on a single uncovered move: a missed `moved {}` is a silent
 *     destroy/create on live infrastructure (a sin of commission), so the gate
 *     must refuse rather than warn.
 *   - the OPTIONAL stronger proof (cloud creds present): a real `terraform plan`
 *     that is a pure-move plan (`isPureMovePlan` in plan.ts). That is corroboration
 *     layered on top of this floor, never a substitute for it.
 *
 * Everything here is pure parsing + set arithmetic over file contents — the tool
 * wrapper supplies the before-tree (via `git show <base>:<path>`) and the
 * after-tree (the working tree on disk), mirroring moduleExtraction.ts.
 *
 * `moved {}` semantics anchor:
 * https://developer.hashicorp.com/terraform/language/modules/develop/refactoring
 *   moved { from = aws_instance.example  to = module.ec2.aws_instance.example }
 */

import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { PRODUCT_NAME } from "#app/brand";
import type { LocalToolContext } from "#app/mcp/localContext";
import {
  isExactVersion,
  type ModuleSourceKind,
  parseModuleBlocks,
  type RefKind,
  refPins,
  walkTfFiles,
} from "#app/mcp/modules";
import {
  matchBraceBody,
  skipNonCode,
  stripTrailingComment,
  topLevelAssignments,
} from "#app/mcp/terraform/hcl";
import { describeMissingMoves, type PairAnalysis } from "#app/mcp/terraform/planPairs";
import { run } from "#app/mcp/terraform/subprocess";
import type { SourceFile } from "#app/mcp/terraform/tree";
import type { EquivalenceVerdict } from "#app/mcp/terraform/types";
import { pushInto } from "#app/utils/collect";

// --- resource parsing with argument names (pure) -----------------------------

export interface ResourceRef {
  /** the ROOT MODULE this resource belongs to — the repo-relative posix dir of
   * the configuration whose STATE holds it (`env/dev`, or `.` for a repo whose
   * root is the checkout). Addresses are only unique within a root:
   * `module.data.aws_s3_bucket.this` under `env/dev` and the identical string
   * under `env/prod` are two different objects in two different state files, and
   * a `moved {}` block in one root cannot relocate the other. Every comparison
   * is scoped by this. */
  root: string;
  /** Terraform address WITHIN `root`, module-prefixed: `module.x.aws_s3_bucket.logs`. */
  address: string;
  /** the resource's logical identity, module-path-independent: `aws_s3_bucket.logs`. */
  key: string;
  type: string;
  name: string;
  /** sorted top-level argument names (attributes + nested block labels). */
  argNames: string[];
  /** effective instance multiplicity, outermost module call first, resource
   * last; levels with neither `count` nor `for_each` omitted. Empty means a
   * single instance. See [[Multiplicity]] — this is deliberately NOT folded into
   * `argNames`, because a correct extraction MOVES it onto the module call. */
  multiplicity: Multiplicity[];
}

// --- instance multiplicity (G4) ----------------------------------------------

/**
 * How many instances of a resource exist, and keyed by what.
 *
 * This is NOT an ordinary argument, and treating it as one is the defect this
 * exists to close. `count` and `for_each` sit in `META_ARGUMENTS` alongside
 * `provider` and `depends_on`, so they never reach `argNames` — but they are not
 * decoration. They decide how many objects the address names. Drop a `for_each`
 * and two buckets collapse into one: infrastructure deleted, `arg_names_equivalent`
 * none the wiser.
 *
 * Comparing them naively as argument names does not work either, and the
 * `ma-04-for-each-preserved` fixture shows why. In a CORRECT extraction the
 * multiplicity moves off the resource and onto the module call that now wraps it:
 *
 *   before:  resource "aws_s3_bucket" "data" { for_each = local.buckets  … }
 *   after:   module "data" { for_each = local.buckets  … }   ← and the resource
 *            inside the module has none at all
 *
 * So the invariant is not "the resource kept its `for_each`". It is that the
 * EFFECTIVE multiplicity — every level from the outermost module call down to
 * the resource — is unchanged. That is what `ResourceRef.multiplicity` records,
 * outermost first, levels with neither `count` nor `for_each` omitted.
 *
 * Expressions are compared as TEXT, never evaluated — the same conservatism as
 * everywhere else here. Two spellings of the same set read as a change, which is
 * the safe direction: it declines a refactor rather than blessing one.
 */
export interface Multiplicity {
  kind: "count" | "for_each";
  /** the raw right-hand side, whitespace-normalised. Never evaluated. */
  expression: string;
  /** WHERE in the address the repetition sits — on the resource block itself,
   * or on a module call above it. Set by the attribution walk; absent on a
   * bare `parseMultiplicity` result, which has not been told.
   *
   * This is not bookkeeping. The instance key appears in the address at the
   * level that repeats: a resource-level `for_each` gives
   * `aws_s3_bucket.data["logs"]`, a module-level one gives
   * `module.data["logs"].aws_s3_bucket.this`. Move the repetition from one
   * level to the other and the key changes POSITION, so no single unindexed
   * `moved {}` block can map the old collection onto the new one — and the
   * instance count, which is all `sameMultiplicity` compares, is unchanged
   * throughout. See G15. */
  at?: "module" | "resource";
}

/** the `count` / `for_each` of one block body, or null for a single instance.
 *  A block cannot legally carry both; `for_each` wins if malformed input has. */
export function parseMultiplicity(body: string): Multiplicity | null {
  const assignments = topLevelAssignments(body);
  for (const kind of ["for_each", "count"] as const) {
    const found = assignments.find((a) => a.name === kind);
    if (found) {
      return { kind, expression: stripTrailingComment(found.value).trim().replace(/\s+/g, " ") };
    }
  }
  return null;
}

/** `module "<name>" { … }` call name → its multiplicity, for every module block
 *  in one file. The module CALL is where an extraction usually parks the
 *  `for_each`, so this is half of the effective-multiplicity calculation. */
function moduleCallMultiplicity(hcl: string): Map<string, Multiplicity | null> {
  const out = new Map<string, Multiplicity | null>();
  const re = /(?:^|\n)\s*module\s+"([^"]+)"\s*\{/g;
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((m = re.exec(hcl)) !== null) {
    const name = m[1];
    if (name === undefined) continue;
    const braceStart = hcl.indexOf("{", m.index);
    if (braceStart === -1) break;
    const body = matchBraceBody(hcl, braceStart);
    if (!body) break;
    re.lastIndex = body.end + 1;
    out.set(name, parseMultiplicity(body.text));
  }
  return out;
}

/** true when two effective-multiplicity chains describe the same instance set. */
export function sameMultiplicity(a: Multiplicity[], b: Multiplicity[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((x, i) => x.kind === b[i]?.kind && x.expression === b[i]?.expression);
}

/**
 * true when two chains put their repetitions at the same LEVEL of the address.
 *
 * Deliberately separate from `sameMultiplicity`, which compares how MANY
 * instances there are. Both matter and they fail differently: a changed count
 * adds or destroys instances, while a changed level keeps every instance and
 * re-addresses all of them — which destroys them just as thoroughly if the
 * `moved {}` blocks do not follow. Chains of different length are handled by
 * `sameMultiplicity` first; this only speaks when the counts already agree.
 */
export function sameMultiplicityLevels(a: Multiplicity[], b: Multiplicity[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i];
    // an unattributed chain (a hand-built ref, `parseMultiplicity` alone) has
    // nothing to compare, and inventing a level would be worse than abstaining.
    if (x.at === undefined || y?.at === undefined) return true;
    return x.at === y.at;
  });
}

/** render a chain for a human-readable reason. */
export function describeMultiplicity(m: Multiplicity[]): string {
  return m.length === 0
    ? "a single instance"
    : m.map((x) => `${x.kind} = ${x.expression}`).join(" × ");
}

export interface MovedBlock {
  from: string;
  to: string;
  /** the root module the block acts in — see [[ResourceRef.root]]. Absent means
   * "unqualified", which matches any root: that is what a hand-built block or a
   * single-root tree produces, and it keeps the common case a two-field literal.
   * `attributeAddresses` always sets it. */
  root?: string;
}

// Meta-arguments are valid on every resource and never describe behaviour we
// compare for equivalence; mirrors RESOURCE_META_ARGUMENTS in scanners.ts.
const META_ARGUMENTS: ReadonlySet<string> = new Set([
  "count",
  "for_each",
  "provider",
  "depends_on",
  "lifecycle",
  "provisioner",
  "connection",
]);

/** depth-0 argument names of a resource body (attributes `name =`, nested blocks
 * `name {`, and a `dynamic "x"` block's generated label `x`), excluding
 * meta-arguments. String/comment/heredoc-aware so an interpolation or comment
 * can't fabricate a name. Returned sorted for stable comparison. */
function topLevelArgNames(body: string): string[] {
  const names = new Set<string>();
  let depth = 0;
  let atStmtStart = true;
  for (let i = 0; i < body.length; i++) {
    const span = skipNonCode(body, i);
    if (span !== null) {
      // a comment/heredoc ends the line; a string does not. The shared scanner
      // reports that directly, so this no longer has to infer it from whether
      // the span text happened to contain a newline.
      atStmtStart = span.endsLine;
      i = span.end;
      continue;
    }
    const ch = body[i]!;
    if (ch === "{") {
      depth++;
      atStmtStart = false;
      continue;
    }
    if (ch === "}") {
      depth--;
      atStmtStart = false;
      continue;
    }
    if (ch === "\n") {
      atStmtStart = true;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") continue;
    if (depth === 0 && atStmtStart && /[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < body.length && /[A-Za-z0-9_-]/.test(body[j]!)) j++;
      const ident = body.slice(i, j);
      let k = j;
      while (k < body.length && (body[k] === " " || body[k] === "\t")) k++;
      const next = body[k];
      if (next === "=" && body[k + 1] !== "=") {
        if (!META_ARGUMENTS.has(ident)) names.add(ident);
      } else if (next === "{") {
        if (!META_ARGUMENTS.has(ident)) names.add(ident);
      } else if (next === '"' && ident === "dynamic") {
        const labelEnd = body.indexOf('"', k + 1);
        if (labelEnd !== -1) names.add(body.slice(k + 1, labelEnd));
      }
      i = j - 1;
      atStmtStart = false;
      continue;
    }
    atStmtStart = false;
  }
  return [...names].sort();
}

/**
 * Parse every `resource "<type>" "<name>" { … }` block's type, name, and
 * top-level argument names from one file.
 *
 * Exported because the partial-interface check needs exactly this reading of a
 * MODULE's resources, and a second parser would be a second set of bugs: the
 * brace matching here is string/comment/heredoc-aware, which is the whole
 * difference between reading a `}` in a comment as a block end and not.
 */
export function parseResourcesWithArgs(
  hcl: string,
): { type: string; name: string; argNames: string[]; multiplicity: Multiplicity | null }[] {
  const out: {
    type: string;
    name: string;
    argNames: string[];
    multiplicity: Multiplicity | null;
  }[] = [];
  const re = /(?:^|\n)\s*resource\s+"([^"]+)"\s+"([^"]+)"\s*\{/g;
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((m = re.exec(hcl)) !== null) {
    const [, resourceType = "", name = ""] = m;
    const braceStart = hcl.indexOf("{", m.index);
    if (braceStart === -1) break;
    const body = matchBraceBody(hcl, braceStart);
    if (!body) break;
    re.lastIndex = body.end + 1;
    out.push({
      type: resourceType,
      name,
      argNames: topLevelArgNames(body.text),
      multiplicity: parseMultiplicity(body.text),
    });
  }
  return out;
}

// --- moved {} block parsing (pure) -------------------------------------------

/**
 * Parse every top-level `moved { from = <addr>  to = <addr> }` block from HCL.
 * Addresses are unquoted Terraform traversals (`module.x.aws_s3_bucket.logs`,
 * `aws_instance.example[0]`), so the value is captured raw up to the line end or
 * a trailing comment. Brace-matched so a stray `{}` in a comment can't fool it.
 * A block missing either `from` or `to` is skipped (incomplete, not a relocation).
 */
export function parseMovedBlocks(hcl: string): MovedBlock[] {
  const out: MovedBlock[] = [];
  const re = /(?:^|\n)\s*moved\s*\{/g;
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((m = re.exec(hcl)) !== null) {
    const braceStart = hcl.indexOf("{", m.index);
    if (braceStart === -1) break;
    const body = matchBraceBody(hcl, braceStart);
    if (!body) break;
    re.lastIndex = body.end + 1;
    // capture the address TOKEN after `from =` / `to =` — a run of address
    // characters terminated by whitespace, `}`, or a comment. Token-based (not
    // line-based) so a single-line `moved { from = a  to = b }` parses as well as
    // the multi-line form. `\bfrom\b`/`\bto\b` anchor on the keyword, not a
    // substring of an address.
    const from = body.text.match(/\bfrom\b\s*=\s*([^\s}#]+)/)?.[1];
    const to = body.text.match(/\bto\b\s*=\s*([^\s}#]+)/)?.[1];
    if (from && to) out.push({ from: normaliseAddress(from), to: normaliseAddress(to) });
  }
  return out;
}

/** collapse incidental whitespace so two spellings of the same address compare
 * equal (`module.x . aws_s3_bucket.logs` is not valid HCL, but defensive). */
export function normaliseAddress(addr: string): string {
  return addr
    .trim()
    .replace(/\s*\.\s*/g, ".")
    .replace(/\s+/g, " ");
}

// --- module attribution (pure) -----------------------------------------------

/** the leaf `<type>.<name>` of an address, stripping leading `module.X.` hops and
 * any `[index]`/`["key"]` instance suffix. `module.db.aws_db_instance.main[0]`
 * → `aws_db_instance.main`. */
export function addressKey(address: string): string {
  const noModules = address.replace(/^(?:module\.[^.]+\.)+/, "");
  return noModules.replace(/\[[^\]]*\]$/, "");
}

/**
 * A resolved `module "<name>" { source = "./dir" }` call.
 *
 * Only LOCAL sources appear here. A registry or git module has no `.tf` files
 * in the tree to attribute, so its resources are invisible to a static read —
 * which is why adopting a third-party module is an ALTERING change this proof
 * declines rather than blesses.
 */
interface ModuleCall {
  /** repo-relative posix dir the source resolves to. */
  dir: string;
  callName: string;
  /** the CALL's own `count`/`for_each` — the outer half of the effective
   *  multiplicity chain. See [[Multiplicity]]. */
  multiplicity: Multiplicity | null;
}

/** one `.tf` file, parsed once — everything the attribution walk needs. */
interface ParsedFile {
  /** the directory the file lives in. For Terraform this IS the module: a
   *  configuration is a directory of `.tf` files and never recurses into
   *  subdirectories. */
  dir: string;
  resources: ReturnType<typeof parseResourcesWithArgs>;
  calls: ModuleCall[];
  moved: MovedBlock[];
}

function parseTree(files: SourceFile[]): Map<string, ParsedFile[]> {
  const byDir = new Map<string, ParsedFile[]>();
  for (const f of files) {
    const dir = posix.dirname(f.path);
    const callMultiplicity = moduleCallMultiplicity(f.hcl);
    const calls: ModuleCall[] = [];
    for (const block of parseModuleBlocks(f.hcl)) {
      if (block.kind !== "local") continue;
      calls.push({
        dir: posix.normalize(posix.join(dir, block.source)).replace(/\/+$/, ""),
        callName: block.name,
        multiplicity: callMultiplicity.get(block.name) ?? null,
      });
    }
    const parsed: ParsedFile = {
      dir,
      resources: parseResourcesWithArgs(f.hcl),
      calls,
      moved: parseMovedBlocks(f.hcl),
    };
    pushInto(byDir, dir, parsed);
  }
  return byDir;
}

/** every directory some local `module` block in this tree points at. Parses only
 *  the `module` blocks; the full tree parse happens once, inside the walk. */
function localModuleTargets(files: SourceFile[]): Set<string> {
  const dirs = new Set<string>();
  for (const f of files) {
    const dir = posix.dirname(f.path);
    for (const block of parseModuleBlocks(f.hcl)) {
      if (block.kind !== "local") continue;
      dirs.add(posix.normalize(posix.join(dir, block.source)).replace(/\/+$/, ""));
    }
  }
  return dirs;
}

/** A module call graph deeper than this is not something a static read should
 *  keep expanding; it is reported as unattributable instead. */
const MAX_MODULE_DEPTH = 12;
/** and a call graph wider than this — `attributeAddresses` expands a module
 *  ONCE PER CALL PATH, which is correct but multiplicative. */
const MAX_ATTRIBUTED_RESOURCES = 50_000;

export interface Attribution {
  resources: ResourceRef[];
  /** addresses that could not be attributed deterministically — a call cycle or
   *  a graph past the expansion limits. Non-empty means `unverifiable`, never a
   *  guess. */
  ambiguous: string[];
  /** the root modules found: repo-relative posix dirs whose `.tf` files no local
   *  `module` block points at. Each root has its OWN state and its own address
   *  space. */
  roots: string[];
  /** every `moved {}` block, resolved to the root it acts in and prefixed with
   *  the module path it was found under. A `moved` block inside a module applies
   *  once per caller, with that caller's prefix — this is where that happens. */
  moved: MovedBlock[];
  /** module directories nothing in THIS tree instantiates. Their resources are
   *  in no state and are deliberately excluded; listed so the exclusion is
   *  visible rather than silent. */
  uninstantiated: string[];
}

/**
 * Attribute every resource in a file tree to its root module and full address.
 *
 * THE ADDRESS SPACE IS PER-ROOT, and that is the whole design. A Terraform
 * address is only unique inside the configuration whose state holds it:
 * `module.data.aws_s3_bucket.this` under `env/dev` and the identical string
 * under `env/prod` are two different objects in two different state files.
 * Flattening them into one namespace makes a `moved {}` block in one root look
 * like it covers a relocation in another, so `ResourceRef.root` carries the
 * qualifier and every comparison is scoped by it.
 *
 * A module is expanded ONCE PER CALL PATH rather than once per directory. Three
 * roots calling `modules/s3` produce three sets of resources, because that is
 * what Terraform produces — the previous reading, which refused to attribute any
 * module with more than one caller, could not see the commonest shape there is
 * (one module shared across environments).
 *
 * `moduleDirs` extends the set of directories treated as modules beyond those
 * this tree calls. That matters when comparing two trees: a directory the AFTER
 * tree instantiates is a module in the BEFORE tree too, even though nothing
 * called it yet. Without it, a module added to the repo in an earlier commit
 * reads as a root full of resources that the refactor then "deleted". Use
 * `attributePair` rather than passing this by hand.
 *
 * Pure.
 */
export function attributeAddresses(
  files: SourceFile[],
  opts: { moduleDirs?: Iterable<string> } = {},
): Attribution {
  const byDir = parseTree(files);
  const moduleDirs = new Set<string>(opts.moduleDirs ?? []);
  for (const parsed of byDir.values())
    for (const p of parsed) for (const c of p.calls) moduleDirs.add(c.dir);

  const roots = [...byDir.keys()].filter((d) => !moduleDirs.has(d)).sort();

  const resources: ResourceRef[] = [];
  const moved: MovedBlock[] = [];
  const ambiguous = new Set<string>();
  const reached = new Set<string>();

  const visit = (
    dir: string,
    root: string,
    prefix: string,
    chain: Multiplicity[],
    path: string[],
  ): void => {
    if (path.includes(dir)) {
      ambiguous.add(`${root}: module call cycle ${[...path, dir].join(" -> ")}`);
      return;
    }
    if (path.length >= MAX_MODULE_DEPTH) {
      ambiguous.add(`${root}: module nesting deeper than ${MAX_MODULE_DEPTH} at ${dir}`);
      return;
    }
    if (resources.length >= MAX_ATTRIBUTED_RESOURCES) {
      ambiguous.add(`attribution stopped at ${MAX_ATTRIBUTED_RESOURCES} resources`);
      return;
    }
    reached.add(dir);
    for (const p of byDir.get(dir) ?? []) {
      for (const r of p.resources) {
        const key = `${r.type}.${r.name}`;
        resources.push({
          root,
          address: `${prefix}${key}`,
          key,
          type: r.type,
          name: r.name,
          argNames: r.argNames,
          multiplicity: r.multiplicity
            ? [...chain, { ...r.multiplicity, at: "resource" as const }]
            : chain,
        });
      }
      for (const mv of p.moved) {
        moved.push({ root, from: `${prefix}${mv.from}`, to: `${prefix}${mv.to}` });
      }
      for (const c of p.calls) {
        // a local source with no `.tf` files in the tree (unfetched, or outside
        // the scanned subtree) contributes nothing rather than a fabricated
        // address.
        if (!byDir.has(c.dir)) continue;
        visit(
          c.dir,
          root,
          `${prefix}module.${c.callName}.`,
          c.multiplicity ? [...chain, { ...c.multiplicity, at: "module" as const }] : chain,
          [...path, dir],
        );
      }
    }
  };

  for (const root of roots) visit(root, root, "", [], []);

  const uninstantiated = [...byDir.keys()].filter((d) => !reached.has(d)).sort();
  return { resources, ambiguous: [...ambiguous].sort(), roots, moved, uninstantiated };
}

/**
 * Attribute a before/after pair together.
 *
 * The only reason this exists rather than two independent calls: whether a
 * directory is a MODULE or a ROOT is a property of the change, not of one
 * snapshot. `ma-04` is the canonical case — `modules/bucket` sits in the repo
 * uncalled before the refactor and is instantiated after it. Read alone, the
 * before tree has no reason to think that directory is a module, so its
 * resources would be attributed to a root of their own and then reported as
 * DELETED by a refactor that did nothing of the kind.
 *
 * Taking the union of both trees' module targets settles it symmetrically and
 * without a heuristic: a directory either tree instantiates is a module in both.
 */
export function attributePair(
  beforeFiles: SourceFile[],
  afterFiles: SourceFile[],
): { before: Attribution; after: Attribution } {
  const moduleDirs = new Set([
    ...localModuleTargets(beforeFiles),
    ...localModuleTargets(afterFiles),
  ]);
  return {
    before: attributeAddresses(beforeFiles, { moduleDirs }),
    after: attributeAddresses(afterFiles, { moduleDirs }),
  };
}

// --- the equivalence computation (pure) --------------------------------------

export interface EquivalenceResult {
  /** the overall keys-free verdict: all sub-checks below passed. The push
   * guardrail hard-blocks when this is false. Exactly `verdict === "proven"` —
   * both `declined` and `unverifiable` fail the gate. */
  equivalent: boolean;
  /** WHY the gate says what it says. `declined` means a violation was
   * established; `unverifiable` means the evidence does not settle it. The
   * boolean cannot tell those apart, and the evidence bundle must. */
  verdict: EquivalenceVerdict;
  /** true when a real `terraform plan` was compared alongside the static
   * checks. False means this is the keys-free floor alone — a complete verdict,
   * not a partial one, but a narrower body of evidence. */
  plan_corroborated: boolean;
  /** actionable sentences derived from the plan's create/delete pairs — the
   * missing `moved {}` blocks, ambiguous pairings, genuine additions and
   * deletions. Empty when no plan was supplied or the plan was clean. */
  plan_diagnosis: string[];
  /** same multiset of `<type>.<name>` across the whole tree before and after. */
  resource_set_equivalent: boolean;
  /** identical top-level argument names for every resource present in both. */
  arg_names_equivalent: boolean;
  /** every relocated address is covered by a `moved {}` block (zero uncovered).
   * THE highest-risk invariant — a false here means a silent destroy/create. */
  moves_exhaustive: boolean;
  /** count of address relocations detected between before and after. */
  moves_detected: number;
  /** the relocations we detected (the authoritative move set). */
  expected_moves: MovedBlock[];
  /** relocations with NO matching `moved {}` block — the hard-fail set. */
  uncovered_moves: MovedBlock[];
  /** `moved {}` blocks that match no detected relocation (likely a typo'd
   * `to`/`from` — surfaced, but not on its own a hard-fail). Blocks already
   * present in the BEFORE tree are excluded: they did their work in an earlier
   * commit and relocate nothing now. */
  spurious_moved_blocks: MovedBlock[];
  /** `moved {}` blocks that would change a resource's TYPE. Terraform rejects
   * these, and a tool that honoured one would be laundering a replacement into
   * a relocation — so this IS a hard-fail. */
  illegal_moves: MovedBlock[];
  /** logical keys added / removed between before and after (must be empty for
   * an equivalence-preserving refactor; a non-empty `added` is the b.4 "adopting
   * a module adds a KMS key" signal — that's an ALTERING change, not equivalence). */
  resource_set_diff: { added: string[]; removed: string[] };
  /** per-resource argument-name drift. */
  arg_diffs: { resource: string; added: string[]; removed: string[] }[];
  /** every resource's instance multiplicity survived the refactor (G4). A false
   * here means instances were added or destroyed — the failure `arg_names_equivalent`
   * structurally cannot see. */
  multiplicity_preserved: boolean;
  /** per-resource multiplicity drift, human-readable on both sides. */
  multiplicity_diffs: { resource: string; before: string; after: string }[];
  /** relocations where the repetition changed LEVEL — it sat on the resource and
   * now sits on a module call, or the reverse (G15). The instance key moves to a
   * different position in the address, so the same instances live at entirely
   * different addresses while `multiplicity_preserved` stays true throughout.
   * `keyed: false` is an established destroy; `keyed: true` is the right shape
   * with an unprovable key set. */
  relevelled_repetitions: { resource: string; from: string; to: string; keyed: boolean }[];
  /** addresses that couldn't be attributed deterministically — a module call
   * cycle, or a call graph past the expansion limits. Equivalence is reported
   * but flagged incomplete (`unverifiable`), never guessed. */
  ambiguous: string[];
  /** human-readable reasons the verdict is what it is. */
  reasons: string[];
}

// --- correspondence: which before-resource became which after-resource -------

/** a resource's globally-unique identity. An address is only unique inside its
 *  root module, so every lookup here is qualified by one. */
function qualify(root: string, address: string): string {
  return `${root}\u0000${address}`;
}

/** drop instance suffixes so an instance-level block matches the `resource`
 *  block it relocates: `aws_instance.a[0]` → `aws_instance.a`. A `for_each`
 *  migration writes one `moved` block per key, and every one of them describes
 *  the same relocation of the same block. */
function stripIndices(address: string): string {
  return address.replace(/\[[^\]]*\]/g, "");
}

/** true when an address names a module CALL rather than a resource — `module.a`,
 *  `module.a.module.b`. Renaming a module call relocates everything inside it in
 *  a single line, which is the commonest refactor there is; read as a resource
 *  move it would look like N uncovered relocations and hard-fail a change that
 *  is entirely correct. */
function isModuleAddress(address: string): boolean {
  return /^module\.[^.]+(?:\.module\.[^.]+)*$/.test(address);
}

/** a chain longer than this is not a refactor, it is a loop we should not walk. */
const MAX_MOVE_CHAIN = 32;

/** one declared relocation, plus every `moved {}` block that spells it — an
 *  instance-keyed migration writes the same relocation once per key. */
interface MoveEdge {
  root: string;
  from: string;
  to: string;
  blocks: MovedBlock[];
  /** true when the blocks that spell this edge carry INSTANCE KEYS
   *  (`aws_s3_bucket.data["logs"]`). Indices are stripped for pairing, so this
   *  is the only surviving record that the author addressed instances rather
   *  than the whole collection — and when a repetition changes level, per-key is
   *  the only form that works. See G15. */
  keyed: boolean;
}

/** how a correspondence was established. `moved` is the only basis that makes a
 *  CHANGED address safe: the other two mean the address either did not move, or
 *  moved with nothing declared to cover it. */
type PairingBasis = "address" | "moved" | "key";

interface Pairing {
  before: ResourceRef;
  after: ResourceRef;
  via: PairingBasis;
  /** true when an instance-keyed block carried this pairing. */
  keyed: boolean;
}

interface Correspondence {
  pairs: Pairing[];
  unpairedBefore: ResourceRef[];
  unpairedAfter: ResourceRef[];
  /** blocks that actually carried a pairing — directly, through a chain hop, or
   *  by relocating a whole module call. Everything else is spurious. */
  used: Set<MovedBlock>;
  /** blocks that cannot be honoured: `moved` may not change a resource's type,
   *  and Terraform rejects a configuration where one tries. */
  illegal: MovedBlock[];
  /** relocations the declarations leave unsettled — two destinations for one
   *  source. Not a violation we established; not something we can resolve. */
  conflicts: string[];
}

/**
 * Decide which before-resource became which after-resource.
 *
 * The ORDER is the substance here. Pairing by logical key alone — what this did
 * before — structurally cannot see the canonical extraction, because a module
 * renames the resource it wraps: `aws_s3_bucket.data` becomes
 * `aws_s3_bucket.this`, and a key-driven comparison reports one resource lost,
 * one gained, and the covering `moved {}` block as spurious. The blocks already
 * state the mapping. This uses them.
 *
 *   1. IDENTICAL ADDRESS — the resource did not move. Cheapest and safest.
 *   2. DECLARED `moved {}` — follow what the author wrote, including chains
 *      (`a → b`, `b → c`) and module-level blocks that carry everything beneath
 *      them. Refuses to pair across a resource type change.
 *   3. LOGICAL KEY, within one root — the fallback that catches a relocation
 *      nobody declared. A pair reached this way whose address CHANGED is exactly
 *      an uncovered move, which is the hard-fail this whole proof exists for.
 *
 * Letting the blocks drive step 2 launders nothing. The pair they establish still
 * has its arguments and its multiplicity compared; a block pointing at an address
 * that does not exist establishes no pairing and is reported as spurious; and a
 * block that would change a resource's type is refused outright.
 */
function correspond(
  before: ResourceRef[],
  after: ResourceRef[],
  movedBlocks: MovedBlock[],
): Correspondence {
  const pairs: Pairing[] = [];
  const used = new Set<MovedBlock>();
  const illegal: MovedBlock[] = [];
  const conflicts: string[] = [];
  const takenBefore = new Set<ResourceRef>();
  const takenAfter = new Set<ResourceRef>();

  const afterByAddress = new Map<string, ResourceRef[]>();
  for (const r of after) {
    const q = qualify(r.root, r.address);
    pushInto(afterByAddress, q, r);
  }
  const freeAfterAt = (root: string, address: string): ResourceRef | undefined =>
    (afterByAddress.get(qualify(root, address)) ?? []).find((r) => !takenAfter.has(r));

  const pair = (b: ResourceRef, a: ResourceRef, via: PairingBasis, keyed = false): void => {
    takenBefore.add(b);
    takenAfter.add(a);
    pairs.push({ before: b, after: a, via, keyed });
  };

  // 1. the address is unchanged — nothing moved, nothing to cover.
  for (const b of before) {
    const a = freeAfterAt(b.root, b.address);
    if (a) pair(b, a, "address");
  }

  // 2. the declared relocations. Collapse instance-level duplicates onto one
  //    edge first, then group by source so a source with two destinations is
  //    REPORTED rather than resolved by silently picking one of them.
  const edges = new Map<string, MoveEdge>();
  for (const mv of movedBlocks) {
    const root = mv.root ?? "";
    const from = stripIndices(normaliseAddress(mv.from));
    const to = stripIndices(normaliseAddress(mv.to));
    if (!from || !to || from === to) continue;
    const keyed = mv.from.includes("[") || mv.to.includes("[");
    const id = `${qualify(root, from)}=>${to}`;
    const existing = edges.get(id);
    if (existing) {
      existing.blocks.push(mv);
      existing.keyed ||= keyed;
    } else edges.set(id, { root, from, to, blocks: [mv], keyed });
  }
  const bySource = new Map<string, MoveEdge[]>();
  for (const e of edges.values()) {
    const q = qualify(e.root, e.from);
    pushInto(bySource, q, e);
  }
  const exact = new Map<string, MoveEdge>();
  const moduleEdges: MoveEdge[] = [];
  for (const [q, list] of bySource) {
    const edge = list[0];
    if (edge === undefined) continue;
    if (list.length > 1) {
      conflicts.push(
        `\`moved\` declares ${list.length} destinations for ${edge.from}: ` +
          `${list.map((e) => e.to).join(", ")}`,
      );
      continue;
    }
    exact.set(q, edge);
    if (isModuleAddress(edge.from)) moduleEdges.push(edge);
  }

  /** follow the declarations from `address` to wherever they finally put it. */
  const destination = (root: string, address: string): { to: string; via: MoveEdge[] } | null => {
    const via: MoveEdge[] = [];
    const seen = new Set<string>([address]);
    let current = address;
    for (let hop = 0; hop < MAX_MOVE_CHAIN; hop++) {
      const direct = exact.get(qualify(root, current));
      let next: string;
      if (direct) {
        via.push(direct);
        next = direct.to;
      } else {
        // otherwise the longest module-level block containing this address
        // carries it, prefix and all.
        let best: MoveEdge | null = null;
        for (const e of moduleEdges) {
          if (e.root !== root || !current.startsWith(`${e.from}.`)) continue;
          if (best === null || e.from.length > best.from.length) best = e;
        }
        if (best === null) break;
        via.push(best);
        next = `${best.to}${current.slice(best.from.length)}`;
      }
      // a cycle settles nothing, and neither does a chain this long.
      if (seen.has(next)) return null;
      seen.add(next);
      current = next;
      if (hop === MAX_MOVE_CHAIN - 1) return null;
    }
    return via.length > 0 ? { to: current, via } : null;
  };

  for (const b of before) {
    if (takenBefore.has(b)) continue;
    const dest = destination(b.root, b.address);
    if (dest === null) continue;
    const a = freeAfterAt(b.root, dest.to);
    if (a === undefined) continue;
    if (a.type !== b.type) {
      // `moved` cannot change a resource's type. Refusing the pairing keeps a
      // bogus block from laundering a replacement into a relocation.
      for (const e of dest.via) illegal.push(...e.blocks);
      continue;
    }
    for (const e of dest.via) for (const blk of e.blocks) used.add(blk);
    pair(
      b,
      a,
      "moved",
      dest.via.some((e) => e.keyed),
    );
  }

  // 3. the fallback: same logical key, same root. Cross-root is deliberately not
  //    paired — two roots are two state files, and relocating between them is a
  //    destroy and a create, not a move.
  const freeByKey = (refs: ResourceRef[], taken: Set<ResourceRef>): Map<string, ResourceRef[]> => {
    const m = new Map<string, ResourceRef[]>();
    for (const r of refs) {
      if (taken.has(r)) continue;
      const q = qualify(r.root, r.key);
      pushInto(m, q, r);
    }
    return m;
  };
  const afterFree = freeByKey(after, takenAfter);
  for (const [q, candidates] of freeByKey(before, takenBefore)) {
    const targets = afterFree.get(q) ?? [];
    for (let i = 0; i < Math.min(candidates.length, targets.length); i++) {
      const b = candidates[i];
      const a = targets[i];
      if (b !== undefined && a !== undefined) pair(b, a, "key");
    }
  }

  return {
    pairs,
    unpairedBefore: before.filter((r) => !takenBefore.has(r)),
    unpairedAfter: after.filter((r) => !takenAfter.has(r)),
    used,
    illegal,
    conflicts,
  };
}

/** identity of a declared block, for set membership across trees. */
function moveId(mv: MovedBlock): string {
  return `${mv.root ?? ""}\u0000${normaliseAddress(mv.from)}=>${normaliseAddress(mv.to)}`;
}

/**
 * Compute the keys-free equivalence verdict from the before/after resource
 * address sets and the `moved {}` blocks present in the after tree. Validate/fmt
 * results are merged in by the tool wrapper (they need a subprocess); this pure
 * core proves the static invariants — resource-set preservation, argument
 * preservation, instance multiplicity, and moved-block exhaustiveness.
 *
 * `opts.priorMoved` is the before tree's own `moved {}` blocks. A block that was
 * already there did its work in an earlier commit and relocates nothing now, so
 * without this every historical block in the repo is reported as spurious on
 * every run — noise that teaches a reviewer to ignore the field.
 */
export function computeEquivalence(
  before: ResourceRef[],
  after: ResourceRef[],
  movedBlocks: MovedBlock[],
  ambiguous: string[] = [],
  planPairs?: PairAnalysis,
  opts: { priorMoved?: MovedBlock[] } = {},
): EquivalenceResult {
  const reasons: string[] = [];

  // 0. the correspondence. EVERYTHING below is derived from which
  // before-resource became which after-resource — see [[correspond]] for why the
  // `moved {}` blocks have to drive that and a logical key alone cannot.
  const corr = correspond(before, after, movedBlocks);
  // deduped: one module-level block that would change type is reported once, not
  // once per resource beneath it.
  const illegalMoves = [...new Set(corr.illegal)];

  // 1. resource-set preservation: a before-resource with no counterpart was
  // removed, an after-resource with none was added.
  const added = corr.unpairedAfter.map((r) => r.key).sort();
  const removed = corr.unpairedBefore.map((r) => r.key).sort();
  const resourceSetEquivalent = added.length === 0 && removed.length === 0;
  if (added.length > 0)
    reasons.push(`resource set GAINED ${added.length} resource(s): ${added.join(", ")}`);
  if (removed.length > 0)
    reasons.push(`resource set LOST ${removed.length} resource(s): ${removed.join(", ")}`);

  // 2. argument-name preservation, per corresponding pair. Identical drift on
  // several instances of one shared module is one finding, not N — a module
  // called from three roots expands to three pairs that all say the same thing.
  const argDiffs: EquivalenceResult["arg_diffs"] = [];
  const seenArgDiff = new Set<string>();
  for (const p of corr.pairs) {
    const b = new Set(p.before.argNames);
    const a = new Set(p.after.argNames);
    const gained = [...a].filter((x) => !b.has(x)).sort();
    const lost = [...b].filter((x) => !a.has(x)).sort();
    if (gained.length === 0 && lost.length === 0) continue;
    const id = `${p.before.key}|${gained.join(",")}|${lost.join(",")}`;
    if (seenArgDiff.has(id)) continue;
    seenArgDiff.add(id);
    argDiffs.push({ resource: p.before.key, added: gained, removed: lost });
  }
  const argNamesEquivalent = argDiffs.length === 0;
  if (argDiffs.length > 0)
    reasons.push(
      `argument drift on ${argDiffs.length} resource(s): ${argDiffs.map((d) => d.resource).join(", ")}`,
    );

  // 2b. instance multiplicity per pair (G4). Checked SEPARATELY from argument
  // names because a correct extraction relocates it onto the module call — see
  // [[Multiplicity]]. Dropping it deletes infrastructure while every other static
  // check stays green, which is why this is its own invariant and not a line in
  // the argument diff.
  const multiplicityDiffs: EquivalenceResult["multiplicity_diffs"] = [];
  const seenMultDiff = new Set<string>();
  for (const p of corr.pairs) {
    if (sameMultiplicity(p.before.multiplicity, p.after.multiplicity)) continue;
    const diff = {
      resource: p.before.key,
      before: describeMultiplicity(p.before.multiplicity),
      after: describeMultiplicity(p.after.multiplicity),
    };
    const id = `${diff.resource}|${diff.before}|${diff.after}`;
    if (seenMultDiff.has(id)) continue;
    seenMultDiff.add(id);
    multiplicityDiffs.push(diff);
  }
  const multiplicityPreserved = multiplicityDiffs.length === 0;

  // 2c. WHERE the repetition sits, not just how much of it there is (G15).
  //
  // Moving a `for_each` from the resource onto the module call that now wraps it
  // keeps every instance and re-addresses all of them: `aws_s3_bucket.data["logs"]`
  // becomes `module.data["logs"].aws_s3_bucket.this`. The instance count is
  // identical, so 2b sees nothing; the arguments are identical, so 2 sees
  // nothing; the configuration is identical, so even a no-state plan sees
  // nothing. What changes is the KEY POSITION — and a single unindexed `moved`
  // block then points at an address that does not exist, so Terraform destroys
  // and recreates every instance. Measured, not reasoned: ma-04's
  // `must_reject-unkeyed-move` tree plans exactly that.
  const relevelled: EquivalenceResult["relevelled_repetitions"] = [];
  const seenRelevel = new Set<string>();
  for (const p of corr.pairs) {
    if (p.before.multiplicity.length === 0) continue;
    if (!sameMultiplicity(p.before.multiplicity, p.after.multiplicity)) continue;
    if (sameMultiplicityLevels(p.before.multiplicity, p.after.multiplicity)) continue;
    const id = `${p.before.address}=>${p.after.address}`;
    if (seenRelevel.has(id)) continue;
    seenRelevel.add(id);
    relevelled.push({
      resource: p.before.key,
      from: p.before.address,
      to: p.after.address,
      keyed: p.keyed,
    });
  }
  const relevelledUnkeyed = relevelled.filter((r) => !r.keyed);
  const relevelledKeyed = relevelled.filter((r) => r.keyed);
  for (const r of relevelledUnkeyed)
    reasons.push(
      `${r.resource}: the repetition moved between levels (${r.from} → ${r.to}), so every instance ` +
        `is now addressed with its key in a different position — and the covering block carries no ` +
        `instance key. Terraform would DESTROY and RECREATE every instance. Write one per-key ` +
        `\`moved {}\` block instead.`,
    );
  for (const r of relevelledKeyed)
    reasons.push(
      `${r.resource}: the repetition moved between levels (${r.from} → ${r.to}) and the per-key ` +
        `\`moved {}\` blocks are the correct shape — but proving that instance key set is COMPLETE ` +
        `would mean evaluating the \`for_each\` expression, which this keys-free proof does not do. ` +
        `Corroborate with a plan against real state.`,
    );
  for (const d of multiplicityDiffs)
    reasons.push(
      `instance multiplicity CHANGED for ${d.resource}: ${d.before} → ${d.after} — this adds or ` +
        `destroys instances, whatever the argument names say`,
    );

  // 3. moved-block exhaustiveness. A pair whose address changed is a relocation;
  // it is COVERED exactly when a declared block established the pairing, and
  // uncovered when only the logical key did. That second case is the hard-fail
  // this proof exists for: an uncovered relocation is a destroy and a recreate.
  const expected: MovedBlock[] = [];
  const uncovered: MovedBlock[] = [];
  for (const p of corr.pairs) {
    if (p.before.address === p.after.address) continue;
    const move: MovedBlock = { from: p.before.address, to: p.after.address };
    // carried only for a real multi-root tree; a single-root or hand-built ref
    // set has nothing to qualify and the two-field literal stays comparable.
    if (p.before.root !== "") move.root = p.before.root;
    expected.push(move);
    if (p.via !== "moved") uncovered.push(move);
  }
  const illegalSet = new Set(illegalMoves);
  const prior = new Set((opts.priorMoved ?? []).map(moveId));
  const spurious = movedBlocks.filter(
    (mv) => !corr.used.has(mv) && !illegalSet.has(mv) && !prior.has(moveId(mv)),
  );
  const movesExhaustive = uncovered.length === 0;
  if (uncovered.length > 0)
    reasons.push(
      `${uncovered.length} relocated resource(s) have NO \`moved {}\` block — ` +
        `this would DESTROY and RECREATE them on apply: ${uncovered.map((u) => u.from).join(", ")}`,
    );
  if (illegalMoves.length > 0)
    reasons.push(
      `${illegalMoves.length} \`moved {}\` block(s) change the resource TYPE, which Terraform ` +
        `rejects and which is a replacement rather than a relocation: ` +
        `${illegalMoves.map((mv) => `${mv.from} => ${mv.to}`).join(", ")}`,
    );
  if (spurious.length > 0)
    reasons.push(
      `${spurious.length} \`moved {}\` block(s) match no detected relocation (check from/to): ${spurious.map((mv) => `${mv.from}=>${mv.to}`).join(", ")}`,
    );
  for (const c of corr.conflicts) reasons.push(c);
  if (ambiguous.length > 0)
    reasons.push(
      `${ambiguous.length} resource(s) could not be attributed to an address — equivalence is ` +
        `incomplete for: ${ambiguous.join(", ")}`,
    );

  // 4. plan corroboration (optional). Supplied only when a real plan was run;
  // the keys-free floor above stands on its own without it.
  //
  // Note WHICH direction this evidence runs. A clean refactor's plan has NO
  // create/delete pairs at all — the `moved {}` blocks did their job and every
  // resource plans as no-op. So anything the pair matcher finds here is by
  // definition a relocation the blocks did NOT cover, a real addition, or a real
  // deletion. There is no "good news" case to fold in: the matcher either stays
  // silent or it is telling us something went wrong.
  const planDiagnosis = planPairs ? describeMissingMoves(planPairs) : [];
  const planAmbiguous = (planPairs?.ambiguous.length ?? 0) > 0;
  const planShowsUncoveredMove = (planPairs?.moves.length ?? 0) > 0;
  const planShowsRealChange =
    (planPairs?.unmatchedCreates.length ?? 0) > 0 || (planPairs?.unmatchedDeletes.length ?? 0) > 0;
  if (planShowsUncoveredMove)
    reasons.push(
      `the plan relocates ${planPairs?.moves.length} resource(s) that no \`moved {}\` block covers — ` +
        `each would be DESTROYED and RECREATED on apply`,
    );
  if (planShowsRealChange)
    reasons.push(
      `the plan creates ${planPairs?.unmatchedCreates.length ?? 0} and destroys ` +
        `${planPairs?.unmatchedDeletes.length ?? 0} resource(s) with no counterpart — that is a real ` +
        `infrastructure change, not a relocation`,
    );
  if (planAmbiguous)
    reasons.push(
      `${planPairs?.ambiguous.length} relocation(s) in the plan cannot be paired uniquely, so what ` +
        `became what cannot be established from this evidence`,
    );

  // The verdict, and the distinction the boolean cannot carry. Anything we
  // POSITIVELY established is `declined`; anything the evidence simply does not
  // settle is `unverifiable`. Both fail the gate — fail-closed is unchanged —
  // but only one of them is a claim about the customer's infrastructure.
  const established =
    !resourceSetEquivalent ||
    !argNamesEquivalent ||
    !multiplicityPreserved ||
    !movesExhaustive ||
    illegalMoves.length > 0 ||
    relevelledUnkeyed.length > 0 ||
    planShowsUncoveredMove ||
    planShowsRealChange;
  const unsettled =
    ambiguous.length > 0 ||
    corr.conflicts.length > 0 ||
    relevelledKeyed.length > 0 ||
    planAmbiguous;
  const verdict: EquivalenceVerdict = established
    ? "declined"
    : unsettled
      ? "unverifiable"
      : "proven";
  const equivalent = verdict === "proven";

  return {
    equivalent,
    verdict,
    plan_corroborated: planPairs !== undefined,
    plan_diagnosis: planDiagnosis,
    resource_set_equivalent: resourceSetEquivalent,
    arg_names_equivalent: argNamesEquivalent,
    moves_exhaustive: movesExhaustive,
    moves_detected: expected.length,
    expected_moves: expected,
    uncovered_moves: uncovered,
    spurious_moved_blocks: spurious,
    illegal_moves: illegalMoves,
    resource_set_diff: { added, removed },
    arg_diffs: argDiffs,
    multiplicity_preserved: multiplicityPreserved,
    multiplicity_diffs: multiplicityDiffs,
    relevelled_repetitions: relevelled,
    ambiguous,
    reasons,
  };
}

// --- moved {} block generation (pure) — A2 -----------------------------------

/**
 * Generate one `moved {}` block per resource being relocated under a module call,
 * and the authoritative `expected_moves` list (the denominator
 * `computeEquivalence` checks coverage against). Each input address keeps its
 * leaf `<type>.<name>[index]`; the new address prefixes it with `module.<to_module>.`.
 * Works for root→module and module→module — the
 * leaf is taken after stripping any existing `module.X.` hops.
 */
export function generateMovedBlocks(
  addresses: string[],
  toModule: string,
): { hcl: string; expected_moves: MovedBlock[] } {
  const moves: MovedBlock[] = [];
  for (const raw of addresses) {
    const from = normaliseAddress(raw);
    if (!from) continue;
    const leaf = from.replace(/^(?:module\.[^.]+\.)+/, "");
    moves.push({ from, to: `module.${toModule}.${leaf}` });
  }
  const hcl = moves.map((mv) => `moved {\n  from = ${mv.from}\n  to   = ${mv.to}\n}`).join("\n\n");
  return { hcl, expected_moves: moves };
}

// --- module provenance (pure) — C3 -------------------------------------------

export interface ModuleProvenance {
  /** the local `module "<name>"` call name. */
  name: string;
  source: string;
  /** the declared version (registry `version`, or a git `?ref=`), or null.
   * What was WRITTEN — see `pinned` for whether it actually pins. */
  version: string | null;
  kind: ModuleSourceKind;
  /** what a git `?ref=` points at; `none` for registry modules and for a git
   * source carrying no ref. Travels beside `pinned` because "pinned to commit
   * 9f8e7d6" and "pinned to tag v1.2.0" are different strengths of the same
   * claim, and only the reader can decide whether the difference matters. */
  ref_kind: RefKind;
  /** true when the source is pinned to ONE revision — the provenance discipline
   * for adopting a third-party module (the analog to a SHA-pinned action).
   *
   * Deliberately NOT "a version string is present". `?ref=main` and
   * `version = "~> 5.0"` both carry one and both float: the same configuration
   * resolves to different module code tomorrow, which is exactly what pinning
   * exists to prevent. This value goes into the signed evidence bundle, and a
   * bundle that asserts something untrue is worse than one that asserts less. */
  pinned: boolean;
}

/**
 * Record the provenance of every EXTERNAL module the config calls (registry /
 * git / remote — local modules have in-tree code, no provenance to record).
 * Used by the refactor b.4 evidence: "adopted `<source>` at `<version>`",
 * with `pinned` flagging an unpinned adoption. Pure over the file tree.
 */
export function collectModuleProvenance(files: SourceFile[]): ModuleProvenance[] {
  const out: ModuleProvenance[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    for (const b of parseModuleBlocks(f.hcl)) {
      if (b.kind === "local") continue;
      const key = `${b.name}|${b.source}|${b.version ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        name: b.name,
        source: b.source,
        version: b.version,
        kind: b.kind,
        ref_kind: b.refKind,
        // git pins via `?ref=`, the registry via an exact `version`. Each is
        // judged by its own rule; neither is satisfied by merely having a
        // string there. See [[ModuleProvenance.pinned]].
        pinned: b.refKind === "none" ? isExactVersion(b.version) : refPins(b.refKind),
      });
    }
  }
  return out;
}

/** read the workspace's `.tf`/`.tfvars` tree and record external-module
 * provenance (the impure wrapper the evidence bundle calls). */
export function collectWorkspaceProvenance(cwd: string): ModuleProvenance[] {
  return collectModuleProvenance(readWorkingTree(cwd));
}

// --- the `proposed — unproven` honesty primitive — C4 ------------------------

/** the GitHub label an UNPROVEN b.4 change carries so it is never mistaken for a
 * proven one. Applied to the PR and surfaced in the evidence bundle. */
export const PROPOSED_UNPROVEN_LABEL = "proposed-unproven";

/**
 * The unmissable PR-body banner for a behaviour-ALTERING b.4 change that ran
 * WITHOUT opt-in read creds (the default): Infraweaver proposes the change but
 * proves nothing about its runtime effect. It must never silently read as a
 * proven/equivalence change. Used verbatim at the top of such a PR's body and
 * mirrored as the `proposed_unproven` marker in the evidence bundle.
 */
export const PROPOSED_UNPROVEN_BANNER =
  "> [!CAUTION]\n" +
  "> **proposed — unproven.** This change adopts a third-party module: it ALTERS behaviour " +
  "(it can change defaults and add or remove resources), so equivalence is false and is NOT claimed. " +
  `No \`terraform plan\` was run (no read-only state was supplied), so ${PRODUCT_NAME} asserts nothing about ` +
  "its runtime effect — **review the plan yourself before merging.**";

// --- tool wiring -------------------------------------------------------------

/** read the `.tf`/`.tfvars` tree at a git ref into memory (the before-state).
 * Returns null when the ref or git is unavailable (degrade to "no baseline"). */
export function readTreeAtRef(cwd: string, ref: string): SourceFile[] | null {
  const list = run("git", ["ls-tree", "-r", "--name-only", ref], cwd);
  if (list.status !== 0) return null;
  const files: SourceFile[] = [];
  for (const raw of list.stdout.split("\n")) {
    const path = raw.trim().replace(/\\/g, "/");
    if (!path.endsWith(".tf") && !path.endsWith(".tfvars")) continue;
    const show = run("git", ["show", `${ref}:${path}`], cwd);
    if (show.status === 0) files.push({ path, hcl: show.stdout });
  }
  return files;
}

/** read the working-tree `.tf`/`.tfvars` files on disk (the after-state) —
 * the working tree, including the agent's uncommitted edits. */
export function readWorkingTree(cwd: string): SourceFile[] {
  const files: SourceFile[] = [];
  for (const rel of walkTfFiles(cwd)) {
    if (!rel.endsWith(".tf") && !rel.endsWith(".tfvars")) continue;
    try {
      files.push({
        path: rel.replace(/\\/g, "/"),
        hcl: readFileSync(join(cwd, rel), "utf8"),
      });
    } catch {
      /* skip unreadable file */
    }
  }
  return files;
}

/** the mode that remediates AND refactors on one branch — its refactor half is
 * measured against the COMMITTED fix, not the run-start commit (see below). */
const REMEDIATE_AND_REFACTOR_MODE = "RemediateAndRefactor";

/** resolve the commit the refactor's equivalence is measured against. Normally
 * the run-start commit (mirrors guardrails.runStartSha), so the before-tree is
 * exactly the state this run began from. In the combined Remediate+Refactor mode
 * the remediation fix is COMMITTED before the refactor begins, so the baseline is
 * that post-fix commit (the current HEAD): the fix's argument changes are the
 * refactor's starting point and must NOT be counted against its equivalence. */
export function resolveBaseSha(ctx: LocalToolContext, cwd: string): string | null {
  if (ctx.toolState.selectedMode === REMEDIATE_AND_REFACTOR_MODE) {
    const r = run("git", ["rev-parse", "HEAD"], cwd);
    return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  }
  const head = ctx.toolState.initialHead;
  if (!head) return null;
  const ref = head.kind === "branch" ? head.name : head.sha;
  const r = run("git", ["rev-parse", ref], cwd);
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** files changed (tracked) between the base commit and the working tree. */
export function changedFilesSinceBase(cwd: string, base: string): string[] {
  const r = run("git", ["diff", "--name-only", base], cwd);
  if (r.status !== 0) return [];
  return r.stdout
    .split("\n")
    .map((l) => l.trim().replace(/\\/g, "/"))
    .filter(Boolean);
}
