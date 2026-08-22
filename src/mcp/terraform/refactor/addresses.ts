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

/** the leaf `<type>.<name>` of an address, stripping leading `module.X.` hops and
 * any `[index]`/`["key"]` instance suffix. `module.db.aws_db_instance.main[0]`
 * → `aws_db_instance.main`. */
export function addressKey(address: string): string {
  const noModules = address.replace(/^(?:module\.[^.]+\.)+/, "");
  return noModules.replace(/\[[^\]]*\]$/, "");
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

/** true when an address names a module CALL rather than a resource — `module.a`,
 *  `module.a.module.b`. Renaming a module call relocates everything inside it in
 *  a single line, which is the commonest refactor there is; read as a resource
 *  move it would look like N uncovered relocations and hard-fail a change that
 *  is entirely correct. */
export function isModuleAddress(address: string): boolean {
  return /^module\.[^.]+(?:\.module\.[^.]+)*$/.test(address);
}
