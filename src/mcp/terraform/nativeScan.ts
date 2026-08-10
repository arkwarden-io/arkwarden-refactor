/**
 * The native rule pack as a scanner — one `ScannerOutcome` alongside trivy /
 * checkov / tflint, so everything downstream (grouping, severity gating,
 * suppressions, SARIF, the evidence bundle, the ✗→✓ verifier) treats our own
 * findings exactly like anyone else's, with no special-casing.
 *
 * It re-derives every finding from the tree on each run, which is what makes the
 * ✗→✓ loop work: fix the code and the finding's content id is simply absent from
 * the re-scan.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { walkFilesBySuffix, walkTfFiles } from "#app/mcp/modules";
import { scanDialect } from "#app/mcp/terraform/dialect";
import { scanGovernanceFile } from "#app/mcp/terraform/governance";
import { NATIVE_SOURCE } from "#app/mcp/terraform/nativeRules";
import {
  deprecatedStateLockingToConcerns,
  findDeprecatedStateLocking,
} from "#app/mcp/terraform/stateLocking";
import type { Concern, ScannerOutcome } from "#app/mcp/terraform/types";
import { scanWriteOnlyFiles } from "#app/mcp/terraform/writeOnly";

/**
 * Read every `.tf` under `cwd` ONCE, as `[repo-relative POSIX path, contents]`.
 * Both rule families get the same text: re-reading the tree per rule would double
 * the I/O of every scan, on exactly the monorepos where that is felt. An
 * unreadable file is skipped — it makes the scan smaller, never wrong.
 */
function readTree(cwd: string): [string, string][] {
  const out: [string, string][] = [];
  for (const rel of walkTfFiles(cwd)) {
    try {
      out.push([rel.replace(/\\/g, "/"), readFileSync(join(cwd, rel), "utf8")]);
    } catch {
      /* skip unreadable file */
    }
  }
  return out;
}

/**
 * The OpenTofu-only half of the tree (TOFU-1). Read separately because
 * `walkTfFiles` is a `.tf` suffix walk and every other rule in this pack assumes
 * "`.tf` ⇒ Terraform-loaded, remediable" — widening that walk would sweep
 * `.tofu` files into paths that reason about Terraform's view of the repo. Only
 * [[dialect]] needs both, and it needs them labelled.
 */
function readTofuTree(cwd: string): [string, string][] {
  const out: [string, string][] = [];
  for (const rel of walkFilesBySuffix(cwd, ".tofu")) {
    try {
      out.push([rel.replace(/\\/g, "/"), readFileSync(join(cwd, rel), "utf8")]);
    } catch {
      /* skip unreadable file */
    }
  }
  return out;
}

/**
 * Run the native pack over `cwd`.
 *
 * `ran` is always true: the governance rules need nothing but the source text, so
 * the pack itself never fails to run. When the persisted-secret half could not
 * run (no provider schema) that is reported through `partial` — a coverage gap
 * the verification summary surfaces as INCONCLUSIVE, rather than being folded
 * into a silent "the native pack found nothing".
 */
export function scanNative(cwd: string): ScannerOutcome {
  const files = readTree(cwd);
  const writeOnly = scanWriteOnlyFiles(cwd, files);
  const concerns: Concern[] = [...writeOnly.concerns];
  for (const [file, text] of files) {
    concerns.push(...scanGovernanceFile(text, file).concerns);
    concerns.push(...deprecatedStateLockingToConcerns(findDeprecatedStateLocking(text), file));
  }
  // TOFU-1 — whole-tree, and the only rule here that needs the `.tofu` half:
  // shadowing is a fact about a PAIR of files, so it cannot be derived one file
  // at a time.
  concerns.push(...scanDialect([...files, ...readTofuTree(cwd)]));

  return {
    source: NATIVE_SOURCE,
    ran: true,
    concerns,
    ...(writeOnly.coverageGap
      ? { partial: { check: `${NATIVE_SOURCE}:write-only`, reason: writeOnly.coverageGap } }
      : {}),
  };
}
