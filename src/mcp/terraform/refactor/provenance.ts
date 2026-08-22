/**
 * What a module call's SOURCE proves about it.
 *
 * A `module` block naming a registry or git source is a dependency, and the
 * question an assessor asks of a dependency is whether it is pinned to one
 * revision — a tag, a commit, an exact version — or free to change under the
 * next `init`. That is a fact about the `source` string and nothing else, which
 * is why this needs neither the equivalence proof nor a plan and is consumed on
 * its own by the evidence bundle, the standards report and the posture scan.
 *
 * Pure parsing, plus one variant that walks the workspace for callers that hold
 * no tree of their own.
 */

import {
  isExactVersion,
  type ModuleSourceKind,
  parseModuleBlocks,
  type RefKind,
  refPins,
} from "#app/mcp/modules";
import { readWorkingTree } from "#app/mcp/terraform/refactor/workspace";
import type { SourceFile } from "#app/mcp/terraform/tree";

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
