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
  MODULE_HEADER,
  maskNonCode,
  matchBraceBody,
  RESOURCE_HEADER,
  stripTrailingComment,
  topLevelAssignments,
  topLevelEntries,
  unquoteLabel,
} from "#app/scan/index";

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
  /** the provider configuration that manages the resource, as the ROOT names it
   *  (`aws`, `aws.replica`): the resource's own `provider` meta-argument, or the
   *  default for its type, resolved through every module call's `providers`
   *  map. Absent on a hand-built ref, which is not compared. See
   *  [[moduleCallProviders]]. */
  provider?: string;
}

// --- provider configuration (G16) -------------------------------------------

/**
 * Which provider configuration a resource is managed through is not an
 * argument, and a refactor can change it without touching one. A resource
 * pinned to `provider = aws.replica` (another region) moved into a module whose
 * call passes no `providers` map is managed by the module's DEFAULT `aws` after
 * the move: same arguments, same moves, same configuration — and a different
 * region. Validate accepts it, and a plan without refresh shows a no-op.
 *
 * So, like multiplicity, the invariant is the EFFECTIVE value: the root's name
 * for the configuration, resolved through each module call on the way down.
 */
function parseProvider(body: string): string | null {
  const found = topLevelAssignments(body).find((a) => a.name === "provider");
  return found ? stripTrailingComment(found.value).trim() : null;
}

/** `module "<name>" { … }` call name → its `providers` map (the module's name
 *  for a configuration → the caller's), or null when the call passes none and
 *  the module inherits the caller's default configurations. */
export function moduleCallProviders(hcl: string): Map<string, Map<string, string> | null> {
  const out = new Map<string, Map<string, string> | null>();
  const re = new RegExp(MODULE_HEADER, "g");
  // headers are found in the masked text: a commented-out or heredoc'd block is not a declaration
  const masked = maskNonCode(hcl);
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((m = re.exec(masked)) !== null) {
    const name = m[1] === undefined ? undefined : unquoteLabel(m[1]);
    if (name === undefined) continue;
    // the header's own `{`: an earlier brace on the line can sit in a masked comment
    const braceStart = m.index + m[0].length - 1;
    const body = matchBraceBody(hcl, braceStart);
    if (!body) break;
    re.lastIndex = body.end + 1;
    // the whole value: a `providers` map usually spans lines, and
    // `topLevelAssignments` keeps only the first
    const providers = topLevelEntries(body.text).find(
      (e) => e.kind === "attr" && e.name === "providers",
    );
    if (!providers?.value) {
      out.set(name, null);
      continue;
    }
    const map = new Map<string, string>();
    for (const e of providers.value
      .replace(/(?:#|\/\/)[^\n]*/g, "")
      .matchAll(
        /([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?)\s*=\s*([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?)/g,
      )) {
      if (e[1] && e[2]) map.set(e[1], e[2]);
    }
    out.set(name, map);
  }
  return out;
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
  // comments blanked first: the entry reader does not see a name that follows `/* … */` on its line
  const assignments = topLevelAssignments(maskNonCode(body));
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
  const re = new RegExp(MODULE_HEADER, "g");
  // headers are found in the masked text: a commented-out or heredoc'd block is not a declaration
  const masked = maskNonCode(hcl);
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((m = re.exec(masked)) !== null) {
    const name = m[1] === undefined ? undefined : unquoteLabel(m[1]);
    if (name === undefined) continue;
    // the header's own `{`: an earlier brace on the line can sit in a masked comment
    const braceStart = m.index + m[0].length - 1;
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

// --- static instance keys ----------------------------------------------------

/**
 * The instance keys a repetition produces, or null when they cannot be read off
 * the source alone.
 *
 * The keys-free proof never evaluates an expression, and that is not weakened
 * here: this reads a LITERAL collection and nothing else. `for_each = local.buckets`
 * returns null, because settling it would mean resolving a local, then whatever
 * the local reads, and the moment this file starts doing that it is a partial
 * Terraform interpreter whose disagreements with the real one are silent wrong
 * answers about live infrastructure.
 *
 * What it IS for: a repetition that moved between levels re-addresses every
 * instance, so the per-key `moved {}` blocks have to name each one. Where the
 * collection is written out in the file, "did the author cover every key?" is a
 * set comparison, and answering it is the difference between a correct refactor
 * proving itself with no credentials and a correct refactor being refused.
 *
 * Null is the safe answer everywhere: it leaves the relocation unsettled rather
 * than blessing it, so every abstention below fails towards asking for a plan.
 */
export function enumerateInstanceKeys(m: Multiplicity): string[] | null {
  const expr = m.expression.trim();
  if (m.kind === "count") {
    if (!/^\d+$/.test(expr)) return null;
    const n = Number(expr);
    return n > MAX_ENUMERATED_KEYS ? null : Array.from({ length: n }, (_, i) => String(i));
  }
  const inner = unwrapToset(expr);
  const opens = inner.startsWith("[") ? "]" : inner.startsWith("{") ? "}" : null;
  if (opens === null || !inner.endsWith(opens)) return null;
  const body = inner.slice(1, -1).trim();
  // a `for` expression is a computation, not a literal, and it opens with the
  // same brace or bracket — so it is rejected explicitly rather than parsed.
  if (/^for\b/.test(body)) return null;
  return opens === "]" ? listKeys(body) : objectKeys(body);
}

/** beyond this a key set is not cheaper to enumerate than to plan, and a `count`
 *  typo'd by three orders of magnitude should not become a million-entry set. */
const MAX_ENUMERATED_KEYS = 256;

/** a string literal with no interpolation and no escapes — the only spelling of
 *  a key this reads. `"${var.env}-logs"` is an expression and returns null. */
const PLAIN_STRING = /^"([^"\\$]*)"$/;

/** unwrap one `toset(...)`, the idiomatic wrapper on a `for_each` list. Anything
 *  else (`merge`, `keys`, a bare reference) is left alone and fails the literal
 *  test below. */
function unwrapToset(expr: string): string {
  const m = /^toset\s*\((.*)\)$/s.exec(expr);
  if (!m?.[1]) return expr;
  const inner = m[1].trim();
  // `toset(a) + toset(b)` also matches the regex above; only take the unwrap
  // when the captured text is itself balanced, so the parens really were a pair.
  return depthOf(inner) === 0 ? inner : expr;
}

/** net bracket depth of a span, or NaN if a quote or bracket is unbalanced. */
function depthOf(text: string): number {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === "[" || c === "{" || c === "(") depth++;
    else if (c === "]" || c === "}" || c === ")") {
      depth--;
      if (depth < 0) return Number.NaN;
    }
  }
  return quoted ? Number.NaN : depth;
}

/** split on depth-0 commas, or null when the text is unbalanced. */
function splitTopLevel(text: string): string[] | null {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === "[" || c === "{" || c === "(") depth++;
    else if (c === "]" || c === "}" || c === ")") {
      depth--;
      if (depth < 0) return null;
    } else if (c === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (quoted || depth !== 0) return null;
  parts.push(text.slice(start));
  return parts.map((p) => p.trim()).filter((p) => p !== "");
}

/** indices of the depth-0 `=` that are assignments — not `==`, `!=`, `>=`, `<=`
 *  or `=>`. */
function topLevelAssignmentIndices(text: string): number[] | null {
  const out: number[] = [];
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === "[" || c === "{" || c === "(") depth++;
    else if (c === "]" || c === "}" || c === ")") {
      depth--;
      if (depth < 0) return null;
    } else if (c === "=" && depth === 0) {
      const prev = text[i - 1];
      const next = text[i + 1];
      if (prev === "=" || prev === "!" || prev === ">" || prev === "<") continue;
      if (next === "=" || next === ">") {
        i++;
        continue;
      }
      out.push(i);
    }
  }
  return quoted || depth !== 0 ? null : out;
}

/** keys of a literal list/set: every element must be a plain string, because a
 *  `for_each` over a set of strings keys each instance by its own value. */
function listKeys(body: string): string[] | null {
  const parts = splitTopLevel(body);
  if (parts === null) return null;
  const keys: string[] = [];
  for (const p of parts) {
    const m = PLAIN_STRING.exec(p);
    if (m?.[1] === undefined) return null;
    keys.push(m[1]);
  }
  return distinct(keys);
}

/**
 * Keys of a literal object.
 *
 * HCL separates object elements by a comma OR a newline, and `parseMultiplicity`
 * has already collapsed the newlines — so a comma-free body is one where the
 * separators are gone and the elements can no longer be told apart. That reads as
 * a SINGLE element with several assignments in it, which would under-count the
 * keys and report a covering set as complete when it is missing every key but
 * the first. Requiring exactly one assignment per comma-separated part is what
 * turns that into an abstention instead of a wrong answer.
 */
function objectKeys(body: string): string[] | null {
  const parts = splitTopLevel(body);
  if (parts === null || parts.length === 0) return null;
  const keys: string[] = [];
  for (const p of parts) {
    const eq = topLevelAssignmentIndices(p);
    if (eq === null || eq.length !== 1 || eq[0] === undefined) return null;
    const raw = p.slice(0, eq[0]).trim();
    const quoted = PLAIN_STRING.exec(raw);
    if (quoted?.[1] !== undefined) keys.push(quoted[1]);
    else if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(raw)) keys.push(raw);
    else return null;
  }
  return distinct(keys);
}

/** a duplicate key is malformed input, and guessing which one wins is not this
 *  file's call to make. */
function distinct(keys: string[]): string[] | null {
  return new Set(keys).size === keys.length ? keys : null;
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
  for (const entry of topLevelEntries(body)) {
    // a `dynamic "x"` block generates `x`, so its LABEL is the argument name and
    // the meta-argument filter does not apply to it — `dynamic` itself is never
    // the name.
    if (entry.kind === "dynamic") names.add(entry.name);
    else if (!META_ARGUMENTS.has(entry.name)) names.add(entry.name);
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
export function parseResourcesWithArgs(hcl: string): {
  type: string;
  name: string;
  argNames: string[];
  multiplicity: Multiplicity | null;
  provider: string | null;
}[] {
  const out: {
    type: string;
    name: string;
    argNames: string[];
    multiplicity: Multiplicity | null;
    provider: string | null;
  }[] = [];
  const re = new RegExp(RESOURCE_HEADER, "g");
  // headers are found in the masked text: a commented-out or heredoc'd block is not a declaration
  const masked = maskNonCode(hcl);
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((m = re.exec(masked)) !== null) {
    const resourceType = unquoteLabel(m[1] ?? "");
    const name = unquoteLabel(m[2] ?? "");
    // the header's own `{`: an earlier brace on the line can sit in a masked comment
    const braceStart = m.index + m[0].length - 1;
    const body = matchBraceBody(hcl, braceStart);
    if (!body) break;
    re.lastIndex = body.end + 1;
    out.push({
      type: resourceType,
      name,
      argNames: topLevelArgNames(body.text),
      multiplicity: parseMultiplicity(body.text),
      provider: parseProvider(body.text),
    });
  }
  return out;
}
