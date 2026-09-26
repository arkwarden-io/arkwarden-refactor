/**
 * How a Terraform address is written, and the four questions everyone asks of
 * one.
 *
 * Every other part of the refactor proof compares addresses, and they must agree
 * on what "the same address" means down to the character: whether
 * `module.a[0].aws_s3_bucket.b` and `module.a["x"].aws_s3_bucket.b` are the same
 * resource is the difference between a clean move and a destroy/create on live
 * infrastructure. Two implementations of that question, differing in whitespace
 * or index handling, would produce a proof that is wrong in one direction and
 * silent about it.
 *
 * Pure string work. No parsing, no I/O, no knowledge of what a resource is.
 */

/** collapse incidental whitespace so two spellings of the same address compare
 * equal (`module.x . aws_s3_bucket.logs` is not valid HCL, but defensive). */
export function normaliseAddress(addr: string): string {
  return addr
    .trim()
    .replace(/\s*\.\s*/g, ".")
    .replace(/\s+/g, " ");
}

/**
 * One module hop, bracket-aware: `module.<name>` with an optional
 * `[index]`/`["key"]` on the call. `[^.[]+` (not `[^.]+`) is the load-bearing
 * character class — a quoted instance key can contain a dot
 * (`module.env["eu.west"]`), and a class that stops at the first dot splits the
 * key in half, producing a leaf like `west"].aws_s3_bucket.b`.
 */
const MODULE_HOP = String.raw`module\.[^.[]+(?:\[[^\]]*\])?`;

/** strip leading `module.X.` / `module.X["key"].` hops off an address. */
export function stripModuleHops(address: string): string {
  return address.replace(new RegExp(`^(?:${MODULE_HOP}\\.)+`), "");
}

/**
 * The module CALL NAMES an address passes through, outermost first, with any
 * instance key dropped: `module.env["dev"].module.data.aws_s3_bucket.this` →
 * `["env", "data"]`.
 *
 * Shares `MODULE_HOP` with the strippers deliberately. A caller that needs to
 * WALK the calls (rather than discard them) was otherwise obliged to write a
 * second hop pattern, and two readings of "where does one hop end" is exactly
 * the disagreement this file exists to prevent.
 */
export function moduleHops(address: string): string[] {
  const hops: string[] = [];
  const re = new RegExp(`^(${MODULE_HOP})\\.`);
  let rest = normaliseAddress(address);
  for (;;) {
    const m = re.exec(rest);
    if (m?.[1] === undefined) return hops;
    hops.push(m[1].slice("module.".length).replace(/\[[^\]]*\]$/, ""));
    rest = rest.slice(m[0].length);
  }
}

/** the leaf `<type>.<name>` of an address, stripping leading `module.X.` hops and
 * any `[index]`/`["key"]` instance suffix. `module.db.aws_db_instance.main[0]`
 * → `aws_db_instance.main`. */
export function addressKey(address: string): string {
  return stripModuleHops(address).replace(/\[[^\]]*\]$/, "");
}

/** a resource's globally-unique identity. An address is only unique inside its
 *  root module, so every lookup here is qualified by one. */
export function qualify(root: string, address: string): string {
  return `${root}\u0000${address}`;
}

/** drop instance suffixes so an instance-level block matches the `resource`
 *  block it relocates: `aws_instance.a[0]` → `aws_instance.a`. A `for_each`
 *  migration writes one `moved` block per key, and every one of them describes
 *  the same relocation of the same block. */
export function stripIndices(address: string): string {
  return address.replace(/\[[^\]]*\]/g, "");
}

/**
 * Every instance key written into an address, outermost first and AS WRITTEN —
 * quotes kept: `aws_s3_bucket.data["logs"]` → `['"logs"']`,
 * `module.data["logs"].aws_s3_bucket.this` → `['"logs"']`, `aws_instance.a[0]` →
 * `["0"]`.
 *
 * The quotes are the key's type, and they are kept because the type is part of
 * the address: `[80]` is a `count` index and `["80"]` a `for_each` key, and a
 * block naming one never moves an instance addressed by the other. Unquoting
 * here would let a `for_each` over `toset(["80"])` read as covered by `[80]`.
 *
 * The counterpart to {@link stripIndices}, which throws these away so an
 * instance-level block pairs with the block it relocates. Both readings are
 * needed and they answer different questions: pairing asks WHICH RESOURCE moved,
 * and a relevelled repetition then asks WHICH INSTANCES the author covered — the
 * key survives the move while its position in the address does not.
 */
export function instanceKeysOf(address: string): string[] {
  const out: string[] = [];
  for (const m of normaliseAddress(address).matchAll(/\[([^\]]*)\]/g))
    out.push((m[1] ?? "").trim());
  return out;
}

/** true when an address names a module CALL rather than a resource — `module.a`,
 *  `module.a.module.b`. Renaming a module call relocates everything inside it in
 *  a single line, which is the commonest refactor there is; read as a resource
 *  move it would look like N uncovered relocations and hard-fail a change that
 *  is entirely correct. */
export function isModuleAddress(address: string): boolean {
  return new RegExp(`^${MODULE_HOP}(?:\\.${MODULE_HOP})*$`).test(address);
}
