/**
 * `provider-version-range` — a root's provider constraint is a range, and nothing pins it.
 *
 * TWO RULES ALREADY SAY NEARBY THINGS, so this one is drawn around them. `unpinned-provider-version`
 * owns constraints that admit more than one MAJOR (or none at all); this rule skips those and
 * speaks only about ranges confined to one major, which that rule deliberately lets through as the
 * ecosystem norm (`~> 6.0`). They are a norm because of the lock file: the constraint says what is
 * acceptable, the lock file says what was chosen. So the finding is not "a range exists" but "a
 * range exists and no lock file entry pins it" — exactly the shape in which the next release,
 * whatever it is, installs without a commit. A provider the root's own `.terraform.lock.hcl`
 * records is never reported.
 *
 * ROOTS ONLY. A module declares the range it was tested against and the root decides the version;
 * reporting modules would flag every published module in a monorepo.
 *
 * Pure over the tree and the lock-file texts. Silent when the lock-file walk was cut short: whether
 * a lock file covers the provider is then unknown, and the missing-lock-file rule already reports
 * that gap.
 */

import { classifyRootDirs, groupFilesByDir } from "#app/mcp/roots";
import { lineOf } from "#app/mcp/terraform/hcl";
import {
  BAND_SEVERITY,
  NATIVE_SOURCE,
  PROVIDER_VERSION_RANGE,
} from "#app/mcp/terraform/nativeRules";
import { where } from "#app/mcp/terraform/prose";
import { LOCK_FILE_NAME, parseLockFile } from "#app/mcp/terraform/providerLockFiles";
import { parseRequiredProviders } from "#app/mcp/terraform/scanners";
import { bareProviderSource, INCIDENT_NOTE } from "#app/mcp/terraform/supplyChainIncident";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";
import { spansMajors } from "#app/mcp/terraform/versionGuard";

/** `6.75.0`, `= 6.75.0`, `=v6.75.0`, `6.76.0-rc1`: one version and nothing else. */
const EXACT = /^\s*=?\s*v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\s*$/;

/** a constraint made of comparators we understand — anything else is not judged. */
const COMPARATORS = /^\s*(?:~>|>=|<=|!=|=|>|<)?\s*v?\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?\s*$/;

function isRange(constraint: string): boolean {
  if (EXACT.test(constraint)) return false;
  return constraint.split(",").every((part) => COMPARATORS.test(part));
}

function dirOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

export function scanProviderVersionRanges(input: {
  files: readonly SourceFile[];
  lockFiles: ReadonlyMap<string, string>;
  lockWalkTruncated: boolean;
}): Concern[] {
  if (input.lockWalkTruncated) return [];
  const byDir = groupFilesByDir(input.files);
  const { roots } = classifyRootDirs(byDir);

  // what each root's own lock file records, by bare source
  const locked = new Map<string, Set<string>>();
  for (const [path, text] of input.lockFiles) {
    locked.set(dirOf(path), new Set(parseLockFile(text).map((e) => e.source)));
  }

  const concerns: Concern[] = [];
  const seen = new Set<string>();
  for (const [dir, dirFiles] of byDir) {
    if (!roots.has(dir)) continue;
    for (const file of dirFiles) {
      for (const req of parseRequiredProviders(file.hcl)) {
        if (req.version === null || spansMajors(req.version) || !isRange(req.version)) continue;
        const source = bareProviderSource(req.source ?? `hashicorp/${req.name}`);
        if (locked.get(dir)?.has(source)) continue;
        const key = `${dir}\0${req.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const declared = new RegExp(`(?:^|\\n)([ \\t]*)${req.name}\\s*=`).exec(file.hcl);
        const line = declared
          ? lineOf(file.hcl, declared.index + (declared[0].startsWith("\n") ? 1 : 0))
          : 1;
        concerns.push(
          buildConcern({
            source: NATIVE_SOURCE,
            rule: PROVIDER_VERSION_RANGE,
            file: file.path,
            line,
            severity: BAND_SEVERITY.advisory,
            category: "security",
            evidence:
              `provider \`${req.name}\` (${source}) in ${where(dir)} is constrained to ` +
              `\`${req.version}\`, a range, and this root has no \`${LOCK_FILE_NAME}\` entry for it, ` +
              "so the next `init` installs whichever release in the range is newest that day",
            remediation_hint:
              `Commit this root's \`${LOCK_FILE_NAME}\` (\`terraform init\`, then commit the file), which ` +
              "pins the exact release and its checksums while the range stays as the policy for taking " +
              `updates; or pin an exact version — \`version = "<x.y.z>"\` — in \`required_providers\`. ${INCIDENT_NOTE}`,
          }),
        );
      }
    }
  }
  return concerns;
}
