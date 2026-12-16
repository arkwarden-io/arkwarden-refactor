// What the agent harnesses keep in the run's temp dir that the sandbox must hold read-only or
// hide, and how those paths are made ready. The sandbox itself (`@arkwarden/sandbox`) knows
// nothing of them: `sandboxHost.ts` hands these functions to it as the host's `sealedPaths` and
// `hiddenPaths`, so every launch seals and hides them before the command starts.
import {
  type Dirent,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import {
  EVIDENCE_FILE,
  LEARNINGS_FILE,
  OSCAL_FILE,
  PRODUCT_SLUG,
  SUMMARY_FILE,
  VEX_FILE,
} from "#app/brand";

/**
 * Files in the run's temp dir that carry the product prefix but are the agent's to edit, or
 * outputs of the run: every other `<slug>-*` file there is a harness asset.
 */
const AGENT_OWNED_FILES: ReadonlySet<string> = new Set([
  LEARNINGS_FILE,
  SUMMARY_FILE,
  EVIDENCE_FILE,
  VEX_FILE,
  OSCAL_FILE,
]);

type SealFs = {
  readdir: (path: string) => Dirent[];
};

const realFs: SealFs = {
  readdir: (path) => readdirSync(path, { withFileTypes: true }),
};

/**
 * The harness's own files under the run's temp dir: the PreToolUse gate, the Stop hook, the
 * flag settings and write policy (`<slug>-*` in the directory itself), the OpenCode gate
 * plugin (`<slug>-*` in `.config/opencode/plugin`) and the Claude MCP config. Whatever
 * exists when a shell starts; a missing directory yields nothing.
 */
export function harnessAssets(tempDir: string, fs: SealFs = realFs): string[] {
  const out: string[] = [];
  const addPrefixed = (dir: string, skip: ReadonlySet<string>) => {
    let entries: Dirent[];
    try {
      entries = fs.readdir(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(`${PRODUCT_SLUG}-`)) continue;
      if (skip.has(entry.name)) continue;
      out.push(join(dir, entry.name));
    }
  };
  addPrefixed(tempDir, AGENT_OWNED_FILES);
  addPrefixed(join(tempDir, ".config", "opencode", "plugin"), new Set());
  addPrefixed(join(tempDir, ".claude"), new Set());
  try {
    const mcp = join(tempDir, ".claude", "mcp.json");
    if (statSync(mcp).isFile()) out.push(mcp);
  } catch {
    // no Claude config in this run
  }
  return out;
}

/** The prefix of the private directory, under the run's temp dir, the git askpass server writes
 *  its scripts into. */
export const ASKPASS_DIR_PREFIX = `${PRODUCT_SLUG}-askpass-`;

/**
 * The harness's private directories under the run's temp dir (the git askpass server's), whose
 * contents no sandboxed command may see: a script there embeds the port and the live code that
 * fetch an installation token, and the agent runs as the same user, so mode 0700 does not keep
 * it out. Read-only would not help either; `hideCommands` of the sandbox covers each with an empty tmpfs.
 * The engine's own git runs outside the namespace and still finds the scripts.
 */
export function harnessPrivateDirs(tempDir: string, fs: SealFs = realFs): string[] {
  let entries: Dirent[];
  try {
    entries = fs.readdir(tempDir);
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(ASKPASS_DIR_PREFIX))
    .map((entry) => join(tempDir, entry.name));
}

/**
 * The config trees under the agent's HOME (the run's temp dir, see `agentHomeEnv`) that
 * either harness reads config, hooks, plugins, skills or MCP settings from, or installs
 * code into, with the run's full environment. They are sealed whole: sealing the files
 * that exist is not enough, because the shell could create a new one (an opencode plugin,
 * a `.claude/settings.json` with hooks) and the unsandboxed agent would run it.
 *
 *   - `.config/opencode`: opencode.json, `plugin/` (the gate), agents, commands
 *   - `.config/claude`: `XDG_CONFIG_HOME/claude`, which the harness creates for Claude
 *   - `.config/git`: the XDG git config, read by every `git` the agent CLI runs with this HOME
 *   - `.claude`: Claude's user settings, hooks, agents, commands, skills, `mcp.json`
 *     (opencode reads its skills and CLAUDE.md from here too)
 *   - `.opencode`, `.agents`: the skill directories both harnesses auto-scan
 *   - `.local/share/opencode`: opencode's data directory, whose `bin` it executes
 *   - `.cache/opencode`: opencode's cache, whose `node_modules` it imports provider code from
 *
 * Writable allow-list inside them: none. What the agent writes during a run (the learnings,
 * summary and evidence files, see AGENT_OWNED_FILES) sits directly in the temp dir, which
 * is not sealed, and the harnesses write their own session state from OUTSIDE the
 * namespace, which a read-only bind inside it does not touch.
 */
const CONFIG_SEAL_DIRS: readonly (readonly string[])[] = [
  [".config", "opencode"],
  [".config", "claude"],
  [".config", "git"],
  [".claude"],
  [".opencode"],
  [".agents"],
  [".local", "share", "opencode"],
  [".cache", "opencode"],
];

/**
 * Files directly under the agent's HOME that are sealed whole, with what to create them
 * holding: Claude's own user config, which can name MCP servers (and so commands to run),
 * and git's user config, whose `core.fsmonitor`, `core.pager` or `alias.*` runs a program in
 * every `git` the agent CLI starts with this HOME.
 */
const CONFIG_SEAL_FILES: readonly { name: string; initial: string }[] = [
  { name: ".claude.json", initial: "{}\n" },
  { name: ".gitconfig", initial: "" },
];

/** The config trees and files under `tempDir` to seal. They need not exist yet. */
export function configSealPaths(tempDir: string): string[] {
  return [
    ...CONFIG_SEAL_DIRS.map((parts) => join(tempDir, ...parts)),
    ...CONFIG_SEAL_FILES.map(({ name }) => join(tempDir, name)),
  ];
}

/**
 * Create the config trees (and the Claude and git user configs, empty) before a shell starts, so each
 * can be sealed even when the harness has not written anything there, then check every one:
 * a real directory (a regular file for the user configs) whose real path is where it
 * should be under the temp dir, never a symlink and never reached through one. Each path
 * is created and checked on its own, so one failure cannot skip the rest. Never replaces
 * anything. Throws when any path is wrong or cannot be created, so the shell is refused
 * rather than started with an agent config tree the command could write: a path that is
 * not sealed is one the unsandboxed agent would run code from. Does nothing when the temp
 * dir itself is missing (there is nothing there to protect).
 */
export function prepareConfigSeal(tempDir: string): void {
  let base: string;
  try {
    if (!statSync(tempDir).isDirectory()) return;
    base = realpathSync(tempDir);
  } catch {
    return;
  }
  const problems: string[] = [];
  const check = (path: string, want: "dir" | "file", create: () => void) => {
    try {
      create();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        problems.push(`${path}: cannot create (${(err as Error).message})`);
        return;
      }
    }
    try {
      const info = lstatSync(path);
      const right = want === "dir" ? info.isDirectory() : info.isFile();
      if (info.isSymbolicLink() || !right) {
        problems.push(`${path}: not a real ${want === "dir" ? "directory" : "file"}`);
      } else if (realpathSync(path) !== join(base, relative(tempDir, path))) {
        problems.push(`${path}: reached through a symlink`);
      }
    } catch (err) {
      problems.push(`${path}: ${(err as Error).message}`);
    }
  };
  for (const parts of CONFIG_SEAL_DIRS) {
    const dir = join(tempDir, ...parts);
    check(dir, "dir", () => mkdirSync(dir, { recursive: true }));
  }
  for (const { name, initial } of CONFIG_SEAL_FILES) {
    const file = join(tempDir, name);
    check(file, "file", () => writeFileSync(file, initial, { flag: "wx" }));
  }
  if (problems.length > 0) {
    throw new Error(`the agent's config cannot be sealed in ${tempDir}: ${problems.join("; ")}`);
  }
}
