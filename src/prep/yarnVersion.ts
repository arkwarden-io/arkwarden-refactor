import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Whether the project is on Yarn 2 or later, which has no `--ignore-scripts`
 * (it reads `enableScripts`, and `--mode=skip-build` skips the builds) and spells
 * the frozen install `--immutable`. The declared version decides, then a lockfile
 * (a Berry lockfile opens with a `__metadata` block), then a `.yarnrc.yml`. Only
 * the choice of flags depends on it: what the install may run is decided by where
 * it runs (see `installPlan.ts`), not by anything read here.
 */
export function isYarnBerry(declaredVersion: string | undefined, cwd: string): boolean {
  const major = Number.parseInt(declaredVersion ?? "", 10);
  if (Number.isFinite(major)) return major >= 2;
  for (let dir = cwd; ; dir = dirname(dir)) {
    try {
      if (existsSync(join(dir, "yarn.lock"))) {
        return /^__metadata:/m.test(readFileSync(join(dir, "yarn.lock"), "utf8"));
      }
      if (existsSync(join(dir, ".yarnrc.yml"))) return true;
    } catch {
      // unreadable: fall through to the next directory
    }
    if (existsSync(join(dir, ".git")) || dirname(dir) === dir) return false;
  }
}
