/**
 * References a refactor left pointing at an address it relocated.
 *
 * The equivalence proof compares the relocated resources themselves — the
 * resource set, their arguments, their `moved {}` coverage — and not who points
 * at them. A policy or output that read `aws_s3_bucket.data.arn` before the
 * bucket moved into `module.data` must now read one of the module's outputs;
 * left as it was, it names a resource that no longer exists. `terraform
 * validate` reports that, but only after an `init` that installed every module:
 * when init fails, validate's "Module not installed" is all it says, and that is
 * dropped as noise. This check reads the tree and needs neither.
 */
import { posix } from "node:path";
import { lineOf, skipNonCode } from "#app/mcp/terraform/hcl";
import type { MovedBlock } from "#app/mcp/terraform/refactor/movedBlocks";
import type { SourceFile } from "#app/mcp/terraform/tree";

export interface StaleReference {
  file: string;
  line: number;
  /** the relocated address the reference still names, without instance key. */
  address: string;
}

/** `hcl` with comments and `moved {}` blocks blanked — newlines kept, so line
 *  numbers hold. Strings and heredocs stay: an interpolation is a reference. */
function referenceText(hcl: string): string {
  const out = hcl.split("");
  for (let i = 0; i < hcl.length; i++) {
    const ch = hcl[i];
    const comment = ch === "#" || (ch === "/" && (hcl[i + 1] === "/" || hcl[i + 1] === "*"));
    const span = ch === '"' || ch === "<" || comment ? skipNonCode(hcl, i) : null;
    if (!span) continue;
    if (comment) for (let j = i; j <= span.end; j++) if (out[j] !== "\n") out[j] = " ";
    i = span.end;
  }
  // a moved block names the old address by design
  return out.join("").replace(/\bmoved\s*\{[^}]*\}/g, (block) => block.replace(/[^\n]/g, " "));
}

/** The root-level address a relocation moved away from: `aws_s3_bucket.data`
 *  for a resource (instance key dropped), `module.app` for a renamed call.
 *  null for an address inside a module — that module's own code refers to it
 *  by its local name, which the relocation does not change. */
function relocatedFrom(from: string): string | null {
  const base = from.replace(/\[[^\]]*\]/g, "");
  if (/^module\.[^.]+$/.test(base)) return base;
  if (base.startsWith("module.") || base.startsWith("data.")) return null;
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(base) ? base : null;
}

/** Whether `address` is still declared in `files` (the relocation was not one). */
function declared(files: readonly SourceFile[], address: string): boolean {
  const [kind, name] = address.startsWith("module.")
    ? ["module", address.slice("module.".length)]
    : [`resource\\s+"${address.split(".")[0]}"`, address.split(".")[1]];
  const re = new RegExp(`(?:^|\\n)\\s*${kind}\\s+"${name}"\\s*\\{`);
  return files.some((f) => re.test(f.hcl));
}

/**
 * Every place in a relocation's root that still names the address it moved
 * away from. Each reference found is a defect the proof must refuse.
 */
export function staleReferences(
  after: readonly SourceFile[],
  relocations: readonly MovedBlock[],
): StaleReference[] {
  const out: StaleReference[] = [];
  const seen = new Set<string>();
  for (const move of relocations) {
    const address = relocatedFrom(move.from);
    if (!address) continue;
    const dir = !move.root || move.root === "." ? "" : move.root;
    const files = after.filter(
      (f) => (posix.dirname(f.path) === "." ? "" : posix.dirname(f.path)) === dir,
    );
    if (declared(files, address)) continue;
    const pattern = new RegExp(`(?<![\\w.-])${address.replace(/\./g, "\\.")}(?![\\w-])`, "g");
    for (const file of files) {
      const text = referenceText(file.hcl);
      for (const m of text.matchAll(pattern)) {
        const key = `${file.path}:${m.index}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ file: file.path, line: lineOf(text, m.index), address });
      }
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/** The proof's reason for a set of stale references; null when there are none. */
export function staleReferenceReason(stale: readonly StaleReference[]): string | null {
  if (stale.length === 0) return null;
  const sites = stale.map((s) => `${s.file}:${s.line} (${s.address})`).join(", ");
  return (
    `${stale.length} reference(s) still name a relocated address: ${sites}. ` +
    "The resource now lives in a module — reach it through one of the module's outputs."
  );
}
