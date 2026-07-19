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
import { walkTfFiles } from "#app/mcp/modules";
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

  return {
    source: NATIVE_SOURCE,
    ran: true,
    concerns,
    ...(writeOnly.coverageGap
      ? { partial: { check: `${NATIVE_SOURCE}:write-only`, reason: writeOnly.coverageGap } }
      : {}),
  };
}
