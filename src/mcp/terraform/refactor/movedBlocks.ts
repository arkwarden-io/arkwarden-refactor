/**
 * `moved {}` blocks — reading the ones already written, and authoring the ones a
 * refactor still needs.
 *
 * The highest-risk invariant in the whole product lives on this file's output: a
 * relocated address with no `moved {}` block covering it is a silent
 * destroy/create on live infrastructure. [[equivalence]] hard-fails on a single
 * uncovered move for that reason, and this is where the covering blocks are both
 * recognised and generated.
 *
 * Anchor for the semantics:
 * https://developer.hashicorp.com/terraform/language/modules/develop/refactoring
 *   moved { from = aws_instance.example  to = module.ec2.aws_instance.example }
 *
 * Pure: HCL in, blocks out; blocks in, HCL out.
 */

import { maskNonCode, matchBraceBody } from "#app/mcp/terraform/hcl";
import { normaliseAddress, stripModuleHops } from "#app/mcp/terraform/refactor/addresses";

export interface MovedBlock {
  from: string;
  to: string;
  /** the root module the block acts in — see [[ResourceRef.root]]. Absent means
   * "unqualified", which matches any root: that is what a hand-built block or a
   * single-root tree produces, and it keeps the common case a two-field literal.
   * `attributeAddresses` always sets it. */
  root?: string;
}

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
  // a commented-out or heredoc'd `moved` block relocates nothing
  const masked = maskNonCode(hcl);
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((m = re.exec(masked)) !== null) {
    // the header's own `{`: an earlier brace on the line can sit in a masked comment
    const braceStart = m.index + m[0].length - 1;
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

/** identity of a declared block, for set membership across trees. */
export function moveId(mv: MovedBlock): string {
  return `${mv.root ?? ""}\u0000${normaliseAddress(mv.from)}=>${normaliseAddress(mv.to)}`;
}

/**
 * Generate one `moved {}` block per resource being relocated under a module call,
 * and the authoritative `expected_moves` list (the denominator
 * `computeEquivalence` checks coverage against). Each input address keeps its
 * leaf `<type>.<name>[index]`; the new address prefixes it with `module.<to_module>.`.
 * Works for root→module and module→module — the
 * leaf is taken after stripping any existing `module.X.` hops.
 *
 * `instanceKeys` is for the one relocation this default shape gets WRONG: a
 * repetition that moves off the resource and onto the module call taking it. The
 * instances are unchanged, but the key moves position in the address —
 * `aws_s3_bucket.data["logs"]` becomes `module.data["logs"].aws_s3_bucket.this` —
 * and a single unindexed block then names a source that does not exist, so
 * Terraform destroys and recreates every instance. Pass the keys and each one
 * gets its own block, with the key repositioned onto the module call. Leave it
 * out when the repetition stays where it is (or there is none), where one
 * unindexed block correctly covers the whole collection.
 *
 * `repetition` is required alongside the keys, because the index form is decided
 * by the meta-argument and NOT by what the key looks like: `count` addresses
 * `[0]`, while `for_each = toset(["80", "443"])` addresses `["80"]`. Writing
 * `[80]` for a `for_each` names an instance that does not exist, so the block is
 * a no-op and every port is destroyed and recreated.
 */
export function generateMovedBlocks(
  addresses: string[],
  toModule: string,
  opts: { instanceKeys?: string[]; repetition?: "count" | "for_each" } = {},
): { hcl: string; expected_moves: MovedBlock[] } {
  const moves: MovedBlock[] = [];
  const keys = opts.instanceKeys?.filter((k) => k !== "") ?? [];
  if (keys.length > 0 && opts.repetition === undefined)
    throw new Error("instance keys need `repetition` (count or for_each) to pick the index form");
  if (opts.repetition === "count") {
    const bad = keys.find((k) => !/^\d+$/.test(k));
    if (bad !== undefined) throw new Error(`a \`count\` index is a whole number (got "${bad}")`);
  }
  for (const raw of addresses) {
    const from = normaliseAddress(raw);
    if (!from) continue;
    // bracket-aware: a quoted module instance key can contain a dot
    // (`module.env["eu.west"].aws_s3_bucket.b`), so the strip is shared with
    // [[addressKey]] rather than a second `[^.]+` here.
    const leaf = stripModuleHops(from);
    if (keys.length === 0) {
      moves.push({ from, to: `module.${toModule}.${leaf}` });
      continue;
    }
    // the key is written on the resource before the move and on the module call
    // after it — that repositioning IS the relocation being declared.
    const bare = leaf.replace(/\[[^\]]*\]$/, "");
    const source = from.replace(/\[[^\]]*\]$/, "");
    for (const key of keys) {
      const index = opts.repetition === "count" ? `[${key}]` : `[${hclString(key)}]`;
      moves.push({ from: `${source}${index}`, to: `module.${toModule}${index}.${bare}` });
    }
  }
  const hcl = moves.map((mv) => `moved {\n  from = ${mv.from}\n  to   = ${mv.to}\n}`).join("\n\n");
  return { hcl, expected_moves: moves };
}

/** a `for_each` key as an HCL string literal: the escapes HCL reads inside
 *  quotes, plus the template introducers, which would otherwise make the index an
 *  interpolation rather than the literal key. */
function hclString(key: string): string {
  const body = key
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    // a function, not a string: `$$` in a replacement string is itself an escape.
    .replace(/\$\{/g, () => "$${")
    .replace(/%\{/g, "%%{");
  return `"${body}"`;
}
