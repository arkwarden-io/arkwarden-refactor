/**
 * Registry MODULE version constraints that do not pin — the standing half of the
 * promise the push guardrail already keeps.
 *
 * The scope says a module constraint will not float across a major version, and
 * `assertNoUnreviewedMajorBump` enforces exactly that — on constraints THIS RUN
 * changed. That scoping is right for a guardrail (refusing to widen a constraint
 * costs a customer nothing they already had) and it leaves a hole in the product
 * this engine is for: an INHERITED `module { version = ">= 3.0" }` was never
 * changed by any run, so no guard ever speaks about it, and the supplier-handover
 * estate is precisely where it is most likely to be sitting.
 *
 * Nothing else covered it either. `unpinned-provider-version` is providers, and
 * `unpinned-required-version` is the CLI; a module was the one constraint kind
 * with a guardrail and no detector.
 *
 * WHAT COUNTS AS PINNED is [[spansMajors]], the same predicate the guardrail
 * uses and the provider rule uses — `~> 5.0` is confined to one major and is not
 * reported, `>= 4.0` and a missing `version` are. One definition across the three
 * or they disagree about the same file.
 *
 * REGISTRY MODULES ONLY. A git module pins through `?ref=`, which has entirely
 * different semantics — a ref has no major to cross — and is [[classifyRef]]'s
 * question, reported through module provenance rather than here.
 */

import { parseModuleBlocks } from "#app/mcp/modules";
import {
  BAND_SEVERITY,
  NATIVE_SOURCE,
  UNPINNED_MODULE_VERSION,
} from "#app/mcp/terraform/nativeRules";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";
import { spansMajors } from "#app/mcp/terraform/versionGuard";

export interface UnpinnedModule {
  file: string;
  line: number;
  /** the `module "<name>"` call. */
  name: string;
  source: string;
  /** the written constraint, or null when the call declares no `version`. */
  version: string | null;
}

/** the 1-based line of a `module "<name>"` header in a file. */
function moduleLine(hcl: string, name: string): number {
  const re = new RegExp(`module\\s+"${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*\\{`);
  const at = re.exec(hcl)?.index;
  return at === undefined ? 1 : hcl.slice(0, at).split("\n").length;
}

/** Every registry module call whose constraint admits more than one major. */
export function findUnpinnedModules(files: readonly SourceFile[]): UnpinnedModule[] {
  const out: UnpinnedModule[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    for (const block of parseModuleBlocks(f.hcl)) {
      if (block.kind !== "registry") continue;
      // a call with no `version` admits every major there is, which is the
      // strongest form of the same defect rather than a different one.
      if (block.version !== null && !spansMajors(block.version)) continue;
      // one finding per (source, constraint): a module called from four roots
      // with the same loose pin is one thing to fix, not four.
      const id = `${block.source}|${block.version ?? ""}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        file: f.path,
        line: moduleLine(f.hcl, block.name),
        name: block.name,
        source: block.source,
        version: block.version,
      });
    }
  }
  return out;
}

/** Turn the findings into native concerns. */
export function unpinnedModulesToConcerns(modules: UnpinnedModule[]): Concern[] {
  return modules.map((m) =>
    buildConcern({
      source: NATIVE_SOURCE,
      rule: UNPINNED_MODULE_VERSION,
      file: m.file,
      line: m.line,
      severity: BAND_SEVERITY.verified,
      category: "correctness",
      evidence:
        m.version === null
          ? `\`module "${m.name}"\` sources \`${m.source}\` from a registry with no \`version\` ` +
            "constraint, so `init` resolves the newest published release — a future run can adopt a " +
            "new major, with the resources and defaults that come with it, and no commit in this repo"
          : `\`module "${m.name}"\` constrains \`${m.source}\` to \`${m.version}\`, which admits more ` +
            "than one major — a future `init` can adopt a new major with no commit in this repo",
      remediation_hint:
        'Constrain the module to a single major with the pessimistic operator — `version = "~> 5.0"` ' +
        "— or to an exact version. A module's major bump adds, renames and removes the resources it " +
        "manages, which is why the push guardrail refuses a constraint that crosses or floats across " +
        "one; this is the same boundary, applied to what the repository already contains.",
    }),
  );
}

/** Scan an already-read tree. Pure; no I/O of its own. */
export function scanUnpinnedModules(files: readonly SourceFile[]): Concern[] {
  return unpinnedModulesToConcerns(findUnpinnedModules(files));
}
