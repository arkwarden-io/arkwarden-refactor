// What the sandbox makes read-only for the shell, and how it keeps those paths from being
// swapped out.
//
// The shell runs in its own mount namespace, so a read-only bind there is invisible to the
// host: the action process, the agent harness and the next workflow step still write the
// real files. What it stops is the sandboxed command rewriting something that a more
// privileged process runs or reads afterwards:
//
//   - the harness's hook scripts, the gate plugin and the write policy in the run's temp
//     dir, which the agent CLI executes with its full, secret-bearing environment;
//   - `.git` and the package-manager shim directory;
//   - any directory on PATH that the sandboxed user can write, because the action's own
//     unsandboxed spawns find `git`, `sudo` and the rest there, and every PATH entry under
//     the run's temp dir;
//   - the agent's whole config trees (see CONFIG_SEAL_DIRS), not just the files in them
//     today: the agent CLI loads hooks, plugins, settings and MCP servers from there with
//     its full environment, so a file the shell could CREATE is as good as one it rewrites;
//   - the action's own root (the `_actions` checkout and its node_modules), whose code the
//     hook scripts and later node invocations run outside the sandbox.
//
// A bind on the leaf is not enough. `rename(2)` fails only on a path that IS a mount
// point, so an agent that owns an ancestor directory could move it aside, rebuild it and
// plant its own copy of the asset where the trusted process reads it: a directory rename is
// a file system operation, not a mount operation, and it shows on the host. Every ancestor
// of a sealed path is therefore bound onto itself, recursively (so mounts already made
// below it survive), which makes it a mount point that cannot be renamed and stays writable.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  type Dirent,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  EVIDENCE_FILE,
  LEARNINGS_FILE,
  OSCAL_FILE,
  PRODUCT_SLUG,
  SUMMARY_FILE,
  VEX_FILE,
} from "#app/brand";
import { isRootControlled } from "#app/utils/trustedBinary";

/** wrap `s` as a single-quoted shell token (`'` → `'\''`). */
export function shSingleQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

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
 * it out. Read-only would not help either; {@link hideCommands} covers each with an empty tmpfs.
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

/** Root-side commands covering each of `dirs` that exists with an empty tmpfs; the launch fails
 *  when one cannot be covered. */
export function hideCommands(dirs: readonly string[], mount: string): string {
  const m = shSingleQuote(mount);
  return dirs
    .filter((dir) => isAbsolute(dir))
    .map((dir) => {
      const q = shSingleQuote(dir);
      const message = shSingleQuote(
        `the sandbox could not hide ${dir}, so the shell was not started`,
      );
      return `[ ! -d ${q} ] || ${m} -t tmpfs tmpfs ${q} 2>/dev/null || { echo ${message} >&2; exit ${SEAL_FAILED_STATUS}; };`;
    })
    .join(" ");
}

/**
 * Create the harness's own files directly under `tempDir` (`names`, each carrying the
 * product prefix) as empty regular files, before ANY sandboxed command has run.
 *
 * `harnessAssets` seals only what exists when a launch starts, and the lifecycle hooks and
 * the background dependency install start before the harness writes its scripts. With the
 * names in place first, every launch from the very first one holds them read-only (a
 * path that is a mount point cannot be unlinked, renamed or swapped for a link from inside),
 * and the harness later fills them IN PLACE (`writeHarnessFile`). Never replaces anything:
 * a name that already exists must be a plain, singly linked regular file or this throws.
 */
export function prepareHarnessSeal(tempDir: string, names: readonly string[]): void {
  for (const name of names) {
    const path = join(tempDir, name);
    try {
      writeFileSync(path, "", { flag: "wx", mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const info = lstatSync(path);
    if (!info.isFile()) throw new Error(`${path} is not a regular file; refusing to use it`);
    if (info.nlink > 1) throw new Error(`${path} has more than one link; refusing to use it`);
  }
}

/**
 * Write an executable harness asset (a hook script, the gate, the flag settings) that the
 * agent CLI will run with the run's secrets. The temp dir is writable by every earlier
 * sandboxed command, so the file is not written by name alone: it is opened without
 * following a link (a planted symlink fails the open), checked through the descriptor to be
 * a regular file with a single link (a hardlink shares an inode with a path the shell can
 * still write) and only then truncated, so the check precedes any change to the inode. An
 * existing file is rewritten in place, which keeps the read-only mount a sandbox holds on
 * it; a missing one is created exclusively. `mode` is applied to the descriptor, since
 * `open` leaves the mode of an existing file alone.
 *
 * `O_NOFOLLOW` guards only the last path component. When `root` names a directory the
 * shell can write to (the workspace), a parent of `path` may have been swapped for a link
 * that leaves it, so the write is also confined there: the parent must resolve inside
 * `root` before the open, and the opened descriptor must be a file inside it before
 * anything is truncated (see `assertFdWithin`). Anything else throws.
 */
export function writeHarnessFile(path: string, content: string, mode: number, root?: string): void {
  const noFollow = constants.O_NOFOLLOW;
  const realRoot = root === undefined ? null : realpathSync.native(root);
  // open through the resolved parent, so a link in it is followed at most once, now
  const target = realRoot === null ? path : join(realDirWithin(realRoot, path), basename(path));
  let fd: number;
  let created = false;
  try {
    fd = openSync(target, constants.O_WRONLY | noFollow);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    fd = openSync(
      target,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      mode,
    );
    created = true;
  }
  try {
    if (realRoot !== null) assertFdWithin(fd, realRoot, path, created);
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error(`${path} is not a regular file; refusing to write it`);
    if (info.nlink > 1) {
      throw new Error(`${path} has more than one link; refusing to write it`);
    }
    ftruncateSync(fd, 0);
    fchmodSync(fd, mode);
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

/** True when `path` is `root` or lies below it; both already resolved. */
function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The resolved parent directory of `path`, which must exist and lie inside `realRoot`. */
function realDirWithin(realRoot: string, path: string): string {
  const dir = realpathSync.native(dirname(path));
  if (!isWithin(realRoot, dir)) {
    throw new Error(`${path} resolves outside the workspace; refusing to write it`);
  }
  return dir;
}

/**
 * Confirm the opened descriptor is a file inside `realRoot`, closing the window between
 * resolving the parent and opening the file (the shell can swap a parent for a link in
 * it). On Linux the kernel names the file behind the descriptor; elsewhere the descriptor
 * must be the very inode the resolved parent holds under that name. A file this call
 * created in the wrong place is removed again.
 */
function assertFdWithin(fd: number, realRoot: string, path: string, created: boolean): void {
  const info = fstatSync(fd);
  let actual: string | null = null;
  try {
    actual = readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    // no /proc here: fall back to comparing inodes
  }
  let inside: boolean;
  if (actual !== null) {
    inside = isWithin(realRoot, actual);
  } else {
    try {
      const held = lstatSync(join(realDirWithin(realRoot, path), basename(path)));
      inside = held.dev === info.dev && held.ino === info.ino;
    } catch {
      inside = false;
    }
  }
  if (inside) return;
  if (created && actual !== null) {
    try {
      const there = lstatSync(actual);
      if (there.dev === info.dev && there.ino === info.ino) unlinkSync(actual);
    } catch {
      // already gone
    }
  }
  throw new Error(`${path} resolves outside the workspace; refusing to write it`);
}

/**
 * Create `dir` and any missing parents like `mkdir -p`, but never through a link that
 * leaves `root`: each existing component must resolve inside it, and a missing one is
 * created with a plain `mkdir` (which never follows a link at its own name).
 */
export function mkdirWithin(root: string, dir: string): void {
  const realRoot = realpathSync.native(root);
  // `dir` may name the tree by the root as given or by its resolved path (the root can itself
  // be reached through a link, as a runner workspace under a linked parent is); the root is
  // trusted, so only a link planted INSIDE it is refused, by the per-component check below
  const leavesRoot = (r: string): boolean =>
    r === ".." || r.startsWith(`..${sep}`) || isAbsolute(r);
  let rel = relative(resolve(root), resolve(dir));
  if (leavesRoot(rel)) rel = relative(realRoot, resolve(dir));
  if (leavesRoot(rel)) {
    throw new Error(`${dir} is outside the workspace; refusing to create it`);
  }
  let current = realRoot;
  for (const part of rel.split(sep).filter(Boolean)) {
    const next = join(current, part);
    try {
      mkdirSync(next);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    current = realpathSync.native(next);
    if (!isWithin(realRoot, current)) {
      throw new Error(`${dir} resolves outside the workspace; refusing to create it`);
    }
  }
}

/**
 * Write one engine output (a diff, a thread dump, a log) into a directory the sandboxed
 * shell can write to, and return the path actually written. The engine runs outside the
 * sandbox's mounts as the same user, so a plain `writeFileSync` to a predictable name
 * follows a link the shell planted there and overwrites whatever it points at (a harness
 * script, for one). The file is created exclusively and without following a link
 * (`O_EXCL` fails on any existing entry, a dangling or live symlink included), so nothing
 * that already exists is ever written through. When the preferred name is taken, as it is
 * after a repeated call or when something was planted there, a random suffix is added and
 * the caller reports the returned path.
 */
export function writeToolOutputFile(dir: string, name: string, content: string): string {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let attempt = 0; attempt < 8; attempt++) {
    const path = join(
      dir,
      attempt === 0 ? name : `${stem}-${randomBytes(6).toString("hex")}${ext}`,
    );
    let fd: number;
    try {
      fd = openSync(path, flags, 0o644);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ELOOP") continue;
      throw err;
    }
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    return path;
  }
  throw new Error(`could not create a new file for ${name} in ${dir}; refusing to reuse one`);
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

/**
 * The PATH directories strictly inside `tempDir`, which `writablePathDirs` leaves alone as
 * the agent's workspace. The shim directories there (`pm-bin` and anything else a setup
 * step puts on PATH) hold what the unsandboxed spawns run, so they are sealed. One that
 * does not exist yet is created first: left missing, the shell could create it and plant
 * programs there for the next spawn that finds it on PATH. Throws when one cannot be created
 * or is not a directory.
 */
export function tempDirPathEntries(
  pathValue: string | undefined,
  tempDir: string,
  probe: { realpath?: (path: string) => string } = {},
): string[] {
  const realpath = probe.realpath ?? ((path: string) => realpathSync(path));
  const base = safeRealpath(tempDir, realpath);
  const out = new Set<string>();
  for (const raw of (pathValue ?? "").split(":")) {
    if (!raw || !isAbsolute(raw)) continue;
    const entry = normalize(raw);
    let real: string;
    try {
      real = realpath(entry);
    } catch {
      // not there yet: it is ours to create when it names a place under the temp dir
      if (!within(entry, tempDir) && !within(entry, base)) continue;
      mkdirSync(entry, { recursive: true });
      real = realpath(entry);
    }
    if (real === base || !within(real, base)) continue;
    if (!statSync(real).isDirectory()) {
      throw new Error(`PATH entry ${entry} under the temp dir is not a directory`);
    }
    out.add(real);
  }
  return [...out];
}

/**
 * The action's own root: `GITHUB_ACTION_PATH`, and the package root above the entry module
 * (the nearest directory with a `package.json`, else the entry's directory), which holds
 * `src`, `dist` and `node_modules`. The hook scripts and later node invocations run code
 * from there outside the sandbox. A root that is, holds or sits inside one of
 * `workspaces` is skipped: the checkout and the temp dir are the agent's to write (this is
 * the case for a local `uses: ./` action, which runs from the workspace).
 */
export function actionRootDirs(
  actionPath: string | undefined,
  entryModule: string | undefined,
  workspaces: readonly string[],
  probe: { realpath?: (path: string) => string; hasPackageJson?: (dir: string) => boolean } = {},
): string[] {
  const realpath = probe.realpath ?? ((path: string) => realpathSync(path));
  const hasPackageJson =
    probe.hasPackageJson ??
    ((dir: string) => {
      try {
        return statSync(join(dir, "package.json")).isFile();
      } catch {
        return false;
      }
    });
  const roots = workspaces.filter(Boolean).map((root) => safeRealpath(root, realpath));
  const candidates: string[] = [];
  if (actionPath && isAbsolute(actionPath)) candidates.push(actionPath);
  if (entryModule && isAbsolute(entryModule)) {
    const start = dirname(safeRealpath(entryModule, realpath));
    let root = start;
    for (let dir = start; ; dir = dirname(dir)) {
      if (hasPackageJson(dir)) {
        root = dir;
        break;
      }
      if (dirname(dir) === dir) break;
    }
    candidates.push(root);
  }
  const out = new Set<string>();
  for (const candidate of candidates) {
    try {
      const real = realpath(candidate);
      if (real === sep || !statSync(real).isDirectory()) continue;
      if (roots.some((root) => within(real, root) || within(root, real))) continue;
      out.add(real);
    } catch {
      // missing: nothing to seal
    }
  }
  return [...out];
}

/**
 * The directories on `pathValue` the sandboxed user could write into, which become
 * read-only in the shell. A directory inside the checkout or the run's temp dir is the
 * agent's workspace and stays writable, and so does one only root can change (nothing to
 * guard). Entries that are relative, missing or not directories are skipped.
 */
export function writablePathDirs(
  pathValue: string | undefined,
  workspaces: readonly string[],
  probe: { isRootControlled?: (path: string) => boolean; realpath?: (path: string) => string } = {},
): string[] {
  const rootControlled = probe.isRootControlled ?? ((path: string) => isRootControlled(path));
  const realpath = probe.realpath ?? ((path: string) => realpathSync(path));
  const roots = workspaces.filter(Boolean).map((root) => safeRealpath(root, realpath));
  const out = new Set<string>();
  for (const entry of (pathValue ?? "").split(":")) {
    if (!entry || !isAbsolute(entry)) continue;
    let real: string;
    try {
      real = realpath(entry);
      if (!statSync(real).isDirectory()) continue;
    } catch {
      continue;
    }
    if (roots.some((root) => within(real, root))) continue;
    if (rootControlled(real)) continue;
    out.add(real);
  }
  return [...out];
}

function safeRealpath(path: string, realpath: (path: string) => string): string {
  try {
    return realpath(path);
  } catch {
    return normalize(path);
  }
}

/** is `child` the directory `parent` or somewhere below it? Both are absolute paths. */
export function within(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/** `/a/b/c` → [`/a`, `/a/b`]: every directory above it, shallowest first, never `/` itself. */
export function ancestorsOf(path: string): string[] {
  const out: string[] = [];
  for (let dir = dirname(normalize(path)); dir !== "/" && dir !== "."; dir = dirname(dir)) {
    out.unshift(dir);
  }
  return out;
}

/**
 * The exit status of a launch whose seal did not take: the command never runs. 125 is what
 * `env`, `timeout` and friends use for "the wrapper itself failed".
 */
export const SEAL_FAILED_STATUS = 125;

/**
 * The shell commands, run as root inside the namespace before the privilege drop, that seal
 * `assets`: every ancestor directory bound onto itself recursively (shallowest first, once
 * each), then each asset bound onto itself and remounted read-only, then a check that each
 * one that exists really is read-only. A step that fails is silent while it runs, like the
 * rest of the mount setup, but a seal that did not take is not: the check ends the launch
 * with a message on stderr and status 125 instead of starting a command that can still
 * write what it was meant to leave alone. An asset that does not exist is skipped.
 * `mount` is the absolute path of the mount program.
 *
 * The mounts are made over the paths, so a process that already holds a directory in the
 * old mount (the shell's working directory, as `unshare` leaves it) still reaches the
 * writable originals through a relative path. The caller re-enters its working directory
 * after these commands, before the privilege drop (see `reenterCommand`).
 */
export function sealCommands(assets: readonly string[], mount: string): string {
  const clean = [...new Set(assets.filter((path) => isAbsolute(path)).map(normalize))];
  if (clean.length === 0) return "";
  const m = shSingleQuote(mount);
  const ancestors = [...new Set(clean.flatMap(ancestorsOf))].sort(
    (a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : a > b ? 1 : 0),
  );
  const lineage = ancestors.map((dir) => {
    const q = shSingleQuote(dir);
    return `[ -d ${q} ] && ${m} --rbind ${q} ${q} 2>/dev/null;`;
  });
  const seals = clean.map((path) => {
    const q = shSingleQuote(path);
    return `[ -e ${q} ] && ${m} --bind ${q} ${q} 2>/dev/null && ${m} -o remount,bind,ro ${q} 2>/dev/null;`;
  });
  return [...lineage, ...seals, readOnlyCheck(clean)].join(" ");
}

/** fail the launch when any of `paths` that exists is still writable (see `sealCommands`). */
function readOnlyCheck(paths: readonly string[]): string {
  return paths
    .map((path) => {
      const q = shSingleQuote(path);
      const message = shSingleQuote(
        `the sandbox could not make ${path} read-only, so the shell was not started`,
      );
      return `{ [ ! -e ${q} ] || [ ! -w ${q} ] || { echo ${message} >&2; exit ${SEAL_FAILED_STATUS}; }; };`;
    })
    .join(" ");
}

/**
 * The command that puts the shell's working directory back through the mounts made by the
 * seal. `unshare` starts the shell with its working directory already set, in the old mount:
 * a path resolved from it (`.git/config`, `hooks/pre-commit`) never walks onto a new mount,
 * so it would still reach the writable originals. A `cd` to the same path walks the new
 * mounts. Run it as root, after every mount and before the privilege drop; the working
 * directory survives the `exec` of `setpriv`. A directory that cannot be entered ends the
 * launch (status 125) rather than leaving the command in the unsealed one.
 */
export function reenterCommand(cwd: string): string {
  const q = shSingleQuote(cwd);
  const message = shSingleQuote(
    `the sandbox could not enter ${cwd} after sealing it, so the shell was not started`,
  );
  return `cd -- ${q} || { echo ${message} >&2; exit ${SEAL_FAILED_STATUS}; };`;
}

/**
 * Directories and files under the runner's real home that hold credentials a step may have
 * left there: the CLIs' config (`gh`, gcloud and the rest live in `.config`), the cloud
 * credentials, the container and cluster configs, ssh and gpg keys, and the plain-text
 * credential files of git, npm, pip, Terraform and curl.
 */
const HOME_HIDDEN_DIRS = [
  ".config",
  ".aws",
  ".azure",
  ".docker",
  ".kube",
  ".ssh",
  ".gnupg",
  ".terraform.d",
] as const;
const HOME_HIDDEN_FILES = [
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".terraformrc",
] as const;

/**
 * The commands that make the runner's real home directory read-only for the shell, which
 * has a home of its own (see `shellHomeEnv`). What a command writes into the runner's home
 * is what the engine's unsandboxed spawns read afterwards (`~/.gitconfig`, `~/.terraformrc`,
 * `~/.checkov.yaml`, `~/.tflint.hcl`, a pipx venv under `~/.local`), and the same user owns
 * all of it. The home is bound onto itself recursively and remounted read-only (the top
 * mount only, so the mounts below it keep their own flags), then each workspace inside it
 * (the checkout and the run's temp dir, which sit under the home on a hosted runner) is
 * bound recursively again and remounted writable. Run it after `sealCommands`, so the seals
 * below the home survive in the copy. Empty for a home that is not an absolute directory
 * path, is `/`, is itself a workspace, or does not exist.
 *
 * Read-only is not enough for what a step left there to be read: the shell can still send
 * what it reads to an allowed host. The credential directories and files of
 * `HOME_HIDDEN_DIRS` / `HOME_HIDDEN_FILES` are therefore covered by an empty read-only
 * tmpfs (or `/dev/null`) after the home is sealed, so the shell sees nothing in them. The
 * shell has a home of its own and uses none of them. A path that holds or sits inside a
 * workspace is left alone, and one that exists but cannot be covered ends the launch.
 */
export function homeSealCommands(
  home: string | undefined,
  workspaces: readonly string[],
  mount: string,
  exists: (path: string) => boolean = isDirectory,
): string {
  if (!home || !isAbsolute(home)) return "";
  const root = normalize(home).replace(/\/+$/, "");
  if (root === "" || root === sep || !exists(root)) return "";
  const m = shSingleQuote(mount);
  const q = shSingleQuote(root);
  const spaces = [...new Set(workspaces.filter((ws) => ws && isAbsolute(ws)).map(normalize))];
  // a home that IS a workspace is the agent's to write: nothing to make read-only
  if (spaces.includes(root)) return "";
  const inside = spaces.filter((ws) => within(ws, root)).sort();
  const writable = inside.map((ws) => {
    const w = shSingleQuote(ws);
    return `[ -d ${w} ] && ${m} --rbind ${w} ${w} 2>/dev/null && ${m} -o remount,bind,rw ${w} 2>/dev/null;`;
  });
  const message = shSingleQuote(
    `the sandbox could not make ${root} read-only, so the shell was not started`,
  );
  const hide = (name: string, kind: "dir" | "file"): string[] => {
    const path = join(root, name);
    if (spaces.some((ws) => within(ws, path) || within(path, ws))) return [];
    const p = shSingleQuote(path);
    const failed = shSingleQuote(
      `the sandbox could not hide ${path} from the shell, so the shell was not started`,
    );
    const cover =
      kind === "dir"
        ? `${m} -t tmpfs -o ro tmpfs ${p} 2>/dev/null`
        : `${m} --bind /dev/null ${p} 2>/dev/null`;
    return [
      `[ ! -${kind === "dir" ? "d" : "f"} ${p} ] || ${cover} || { echo ${failed} >&2; exit ${SEAL_FAILED_STATUS}; };`,
    ];
  };
  return [
    `${m} --rbind ${q} ${q} 2>/dev/null && ${m} -o remount,bind,ro ${q} 2>/dev/null;`,
    ...writable,
    `{ [ ! -w ${q} ] || { echo ${message} >&2; exit ${SEAL_FAILED_STATUS}; }; };`,
    ...HOME_HIDDEN_DIRS.flatMap((name) => hide(name, "dir")),
    ...HOME_HIDDEN_FILES.flatMap((name) => hide(name, "file")),
  ].join(" ");
}

/**
 * The commands, run as root inside the namespace before the privilege drop, that put a new
 * tmpfs owned by `owner` over `home` (a directory the engine made for one command). The tmpfs
 * exists in this namespace only: the shell and the engine see the empty directory under it,
 * so nothing the agent wrote earlier is in the home and nothing it writes during the run can
 * reach it. A mount that fails ends the launch with status 125 and a message, never a
 * command with no home of its own.
 */
export function privateHomeCommands(
  home: string,
  mount: string,
  owner: { uid: number; gid: number },
): string {
  const failed = shSingleQuote(
    `the sandbox could not give the command a home of its own at ${home}, so it was not started`,
  );
  return (
    `${shSingleQuote(mount)} -t tmpfs -o mode=0700,uid=${owner.uid},gid=${owner.gid} tmpfs ${shSingleQuote(home)} ` +
    `|| { echo ${failed} >&2; exit ${SEAL_FAILED_STATUS}; };`
  );
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The directories `pipx` installs tools into, from the environment: the venvs
 * (`PIPX_HOME`, where a scanner such as Checkov keeps its code) and the shims
 * (`PIPX_BIN_DIR`). The action's own spawns run what is in them, so the shell must not be
 * able to write there. An entry that is not an existing directory, or sits inside a
 * workspace, is skipped.
 */
export function toolInstallDirs(
  env: { PIPX_HOME?: string | undefined; PIPX_BIN_DIR?: string | undefined },
  workspaces: readonly string[],
  probe: { realpath?: (path: string) => string } = {},
): string[] {
  const realpath = probe.realpath ?? ((path: string) => realpathSync(path));
  const roots = workspaces.filter(Boolean).map((root) => safeRealpath(root, realpath));
  const out = new Set<string>();
  for (const entry of [env.PIPX_HOME, env.PIPX_BIN_DIR]) {
    if (!entry || !isAbsolute(entry)) continue;
    try {
      const real = realpath(entry);
      if (real === sep || !statSync(real).isDirectory()) continue;
      if (roots.some((root) => within(real, root) || within(root, real))) continue;
      out.add(real);
    } catch {
      // missing: nothing to seal
    }
  }
  return [...out];
}
