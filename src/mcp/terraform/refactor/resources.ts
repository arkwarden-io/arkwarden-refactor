/**
 * What a resource IS, read out of HCL: its address, the names of its arguments,
 * and how many instances it makes.
 *
 * This is the layer the equivalence proof compares. It reads argument NAMES
 * rather than values on purpose — the static proof asserts that the same
 * arguments are set on the same resources, which is what survives being moved
 * behind a module boundary; comparing values is the plan-pair matcher's job
 * ([[planPairs]]) and needs a plan.
 *
 * MULTIPLICITY IS PART OF IDENTITY. A resource with `count` is not the same
 * thing as one without, and a `for_each` over a map is not the same as a
 * `count` of the same size: the addresses they produce differ (`[0]` versus
 * `["key"]`), so a move between them needs different `moved {}` blocks. That is
 * why it is parsed here beside the arguments rather than derived later.
 *
 * Pure parsing over file contents, using the shared HCL scanners in [[hcl]] so a
 * brace inside a string or a commented-out block cannot fabricate an argument.
 */

import {
  matchBraceBody,
  skipNonCode,
  stripTrailingComment,
  topLevelAssignments,
} from "#app/mcp/terraform/hcl";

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
export function moduleCallMultiplicity(hcl: string): Map<string, Multiplicity | null> {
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
