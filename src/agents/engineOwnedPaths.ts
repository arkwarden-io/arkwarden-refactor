import { isAbsolute, sep } from "node:path";
import { packageManagerBinDir } from "@arkwarden/core/packageManager";
import { resolveRepoRoot } from "@arkwarden/sandbox/runner";
import { actionRootDirs, within } from "@arkwarden/sandbox/seal";
import { configSealPaths } from "#app/mcp/harnessSeal";
import { runnerEnv } from "#app/utils/processEnv";

/**
 * The paths the agent's NATIVE file tools must never write, in every mode: what the engine
 * itself, or the agent CLI it starts with the run's secrets, executes or loads.
 *
 * WHY THIS EXISTS APART FROM THE WRITE POLICY. The write policy (`writePolicy.ts`) only
 * restricts the guarded modes, and the tmpdir write fence used to sit in Claude's `--settings`
 * rules, which `allowManagedPermissionRulesOnly` makes the CLI ignore in CI. Left to those, a
 * native `Write` to the Stop hook, the PreToolUse gate or the action's own code was command
 * execution outside the sandbox in every other mode. These paths are enforced twice, where each
 * runtime reads them: as managed-settings / `edit` permission denies, and in the gate script
 * (`gateCore.ts`), which refuses them whatever the policy says.
 *
 * Each entry stands for the path itself and everything beneath it. The agent's own files in the
 * run's temp dir (the summary, the learnings, the evidence outputs) are deliberately not here.
 */

export type EngineOwnedPathsParams = {
  /** the run's temp dir, which is also the agent's HOME. */
  tmpdir: string;
  /** absolute paths of the harness's own files in it (hook scripts, gate, settings, write policy). */
  files: readonly string[];
  /** the checkout; the action's root is left out when it sits inside it (`uses: ./`). */
  repoDir?: string;
  /** `GITHUB_ACTION_PATH` and the entry module; injectable for tests. */
  actionPath?: string | undefined;
  entryModule?: string | undefined;
};

/** The `_actions` directory above `path` (the runner's cache of every action in the job), if it is in one. */
function actionsCacheDir(path: string): string | undefined {
  const marker = `${sep}_actions${sep}`;
  const at = path.indexOf(marker);
  return at < 0 ? undefined : path.slice(0, at + marker.length - 1);
}

function repoDirOrCwd(): string {
  try {
    return resolveRepoRoot();
  } catch {
    return process.cwd();
  }
}

export function engineOwnedPaths(params: EngineOwnedPathsParams): string[] {
  const { tmpdir } = params;
  if (typeof tmpdir !== "string" || !isAbsolute(tmpdir)) return [];
  const repoDir = params.repoDir ?? repoDirOrCwd();
  const actionPath = "actionPath" in params ? params.actionPath : runnerEnv.GITHUB_ACTION_PATH;
  const entryModule = "entryModule" in params ? params.entryModule : process.argv[1];
  const actionRoots = actionRootDirs(actionPath, entryModule, [repoDir, tmpdir]);
  const out = new Set<string>([
    // the agent CLI's config trees and user configs, and the corepack shim dir its PATH holds
    ...configSealPaths(tmpdir),
    packageManagerBinDir(tmpdir),
    ...params.files,
    ...actionRoots,
  ]);
  // the runner's cache of every action in the job: later steps run those with the job's
  // environment as well. Left out when it is, holds or sits inside the checkout or temp dir.
  const cache = actionPath && isAbsolute(actionPath) ? actionsCacheDir(actionPath) : undefined;
  if (cache && ![repoDir, tmpdir].some((dir) => within(cache, dir) || within(dir, cache))) {
    out.add(cache);
  }
  return [...out];
}

/** Claude permission-rule forms of {@link engineOwnedPaths} for the write tools: `//abs` and `//abs/**`. */
export function engineOwnedWriteDenyClaude(
  paths: readonly string[],
  tools: readonly string[],
): string[] {
  return paths.flatMap((path) => {
    const abs = `/${path.replace(/\/+$/, "")}`;
    return tools.flatMap((tool) => [`${tool}(${abs})`, `${tool}(${abs}/**)`]);
  });
}

/** OpenCode `edit` permission keys for {@link engineOwnedPaths}: the path, and its subtree. */
export function engineOwnedEditDenyOpencode(paths: readonly string[]): Record<string, "deny"> {
  const rules: Record<string, "deny"> = {};
  for (const path of paths) {
    const trimmed = path.replace(/\/+$/, "");
    rules[trimmed] = "deny";
    rules[`${trimmed}/*`] = "deny";
  }
  return rules;
}
