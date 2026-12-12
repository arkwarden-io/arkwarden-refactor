import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EVIDENCE_FILE, LEARNINGS_FILE, SUMMARY_FILE } from "#app/brand";
import {
  ASKPASS_DIR_PREFIX,
  actionRootDirs,
  configSealPaths,
  harnessAssets,
  harnessPrivateDirs,
  hideCommands,
  homeSealCommands,
  mkdirWithin,
  prepareConfigSeal,
  prepareHarnessSeal,
  privateHomeCommands,
  reenterCommand,
  sealCommands,
  shSingleQuote,
  tempDirPathEntries,
  toolInstallDirs,
  within,
  writablePathDirs,
  writeHarnessFile,
  writeToolOutputFile,
} from "#app/mcp/sandboxSeal";

const MOUNT = "/usr/bin/mount";

describe("shSingleQuote", () => {
  it("wraps a token and closes, escapes and reopens around an embedded quote", () => {
    expect(shSingleQuote("/a b")).toBe("'/a b'");
    expect(shSingleQuote("it's")).toBe("'it'\\''s'");
  });
});

describe("sealCommands", () => {
  it("is empty when there is nothing to seal", () => {
    expect(sealCommands([], MOUNT)).toBe("");
    expect(sealCommands(["relative/path"], MOUNT)).toBe("");
  });

  it("binds every ancestor onto itself recursively, shallowest first and once each, then seals the assets", () => {
    const script = sealCommands(
      ["/home/runner/work/_temp/iw/arkwarden-pretool-gate.mjs", "/home/runner/work/repo/.git"],
      MOUNT,
    );
    const rbinds = [...script.matchAll(/--rbind '([^']+)' '\1'/g)].map((m) => m[1]);
    expect(rbinds).toEqual([
      "/home",
      "/home/runner",
      "/home/runner/work",
      "/home/runner/work/_temp",
      "/home/runner/work/repo",
      "/home/runner/work/_temp/iw",
    ]);
    // a directory is never bound twice, and `/` itself is not an ancestor worth binding
    expect(new Set(rbinds).size).toBe(rbinds.length);
    expect(rbinds).not.toContain("/");
    // every ancestor is bound before the first asset is made read-only
    const firstAsset = script.indexOf(
      "--bind '/home/runner/work/_temp/iw/arkwarden-pretool-gate.mjs'",
    );
    const lastAncestor = script.lastIndexOf("--rbind");
    expect(lastAncestor).toBeLessThan(firstAsset);
    // each asset is bound onto itself and remounted read-only
    for (const asset of [
      "/home/runner/work/_temp/iw/arkwarden-pretool-gate.mjs",
      "/home/runner/work/repo/.git",
    ]) {
      expect(script).toContain(`'${MOUNT}' --bind '${asset}' '${asset}'`);
      expect(script).toContain(`'${MOUNT}' -o remount,bind,ro '${asset}'`);
    }
  });

  it("guards each step on the path existing and silences it, like the rest of the mount setup", () => {
    const script = sealCommands(["/work/repo/.git"], MOUNT);
    expect(script).toContain("[ -d '/work' ] && ");
    expect(script).toContain("[ -e '/work/repo/.git' ] && ");
    expect(script).toContain("2>/dev/null");
  });

  it("quotes a path with a quote or a space in it", () => {
    const script = sealCommands(["/work/it's repo/.git"], MOUNT);
    expect(script).toContain("'/work/it'\\''s repo/.git'");
    expect(script).toContain("'/work/it'\\''s repo'");
  });

  it("runs the mount program it was given, quoted, and no other", () => {
    const script = sealCommands(["/a/b"], "/opt/odd dir/mount");
    expect(script).toContain("'/opt/odd dir/mount' --rbind '/a' '/a'");
    expect(script).not.toMatch(/(^|[^/'])mount --/);
  });
});

describe("the seal check", () => {
  it("ends the launch, naming the path, when a sealed path that exists is still writable", () => {
    const script = sealCommands(["/work/repo/.git"], MOUNT);
    expect(script).toContain("[ ! -e '/work/repo/.git' ] || [ ! -w '/work/repo/.git' ] ||");
    expect(script).toContain(
      "echo 'the sandbox could not make /work/repo/.git read-only, so the shell was not started' >&2; exit 125",
    );
    // after the last seal, so it judges the finished mounts
    expect(script.lastIndexOf("remount,bind,ro")).toBeLessThan(script.indexOf("[ ! -w "));
  });

  it("checks every asset, once", () => {
    const script = sealCommands(["/a/b", "/a/c", "/a/b"], MOUNT);
    expect(script.match(/\[ ! -w /g)).toHaveLength(2);
  });
});

describe("reenterCommand", () => {
  it("changes into the directory by its quoted path and ends the launch when it cannot", () => {
    expect(reenterCommand("/work/it's repo")).toBe(
      "cd -- '/work/it'\\''s repo' || { echo 'the sandbox could not enter /work/it'\\''s repo after sealing it, so the shell was not started' >&2; exit 125; };",
    );
  });
});

describe("homeSealCommands", () => {
  const exists = () => true;

  it("makes the home read-only, then the workspaces inside it writable again, then checks", () => {
    const script = homeSealCommands(
      "/home/runner",
      ["/home/runner/work/repo/repo", "/home/runner/work/_temp"],
      MOUNT,
      exists,
    );
    const at = (needle: string) => script.indexOf(needle);
    expect(at(`'${MOUNT}' --rbind '/home/runner' '/home/runner'`)).toBe(0);
    expect(at(`'${MOUNT}' -o remount,bind,ro '/home/runner'`)).toBeGreaterThan(0);
    for (const ws of ["/home/runner/work/_temp", "/home/runner/work/repo/repo"]) {
      expect(at(`'${MOUNT}' --rbind '${ws}' '${ws}'`)).toBeGreaterThan(
        at("remount,bind,ro '/home/runner'"),
      );
      expect(script).toContain(`'${MOUNT}' -o remount,bind,rw '${ws}'`);
    }
    expect(script).toContain("[ ! -w '/home/runner' ]");
    expect(script).toContain("exit 125");
  });

  it("covers the credential directories and files under the home so the shell cannot read them", () => {
    const script = homeSealCommands("/home/runner", ["/home/runner/work/repo"], MOUNT, exists);
    for (const dir of [".config", ".aws", ".azure", ".docker", ".kube", ".ssh", ".gnupg"]) {
      expect(script).toContain(
        `[ ! -d '/home/runner/${dir}' ] || '${MOUNT}' -t tmpfs -o ro tmpfs '/home/runner/${dir}'`,
      );
    }
    for (const file of [".netrc", ".npmrc", ".git-credentials"]) {
      expect(script).toContain(
        `[ ! -f '/home/runner/${file}' ] || '${MOUNT}' --bind /dev/null '/home/runner/${file}'`,
      );
    }
    // after the home is read-only, so the covers sit on top of it
    expect(script.indexOf("-t tmpfs")).toBeGreaterThan(
      script.indexOf("remount,bind,ro '/home/runner'"),
    );
    // one that cannot be covered ends the launch
    expect(script).toContain("so the shell was not started");
  });

  it("does not cover a credential path that holds or contains a workspace", () => {
    const script = homeSealCommands(
      "/home/runner",
      ["/home/runner/.config/work", "/home/runner/.ssh"],
      MOUNT,
      exists,
    );
    expect(script).not.toContain("tmpfs -o ro tmpfs '/home/runner/.config'");
    expect(script).not.toContain("tmpfs -o ro tmpfs '/home/runner/.ssh'");
    expect(script).toContain("tmpfs -o ro tmpfs '/home/runner/.aws'");
  });

  it("leaves a workspace outside the home alone", () => {
    const script = homeSealCommands("/home/runner", ["/github/workspace"], MOUNT, exists);
    expect(script).not.toContain("/github/workspace");
    expect(script).not.toContain("remount,bind,rw");
  });

  it("does nothing for a home that is unset, relative, `/`, missing, or itself a workspace", () => {
    expect(homeSealCommands(undefined, [], MOUNT, exists)).toBe("");
    expect(homeSealCommands("", [], MOUNT, exists)).toBe("");
    expect(homeSealCommands("home/runner", [], MOUNT, exists)).toBe("");
    expect(homeSealCommands("/", [], MOUNT, exists)).toBe("");
    expect(homeSealCommands("/home/runner", [], MOUNT, () => false)).toBe("");
    expect(homeSealCommands("/home/runner/", ["/home/runner"], MOUNT, exists)).toBe("");
  });

  it("accepts a trailing slash on the home", () => {
    expect(homeSealCommands("/home/runner/", [], MOUNT, exists)).toContain(
      `--rbind '/home/runner' '/home/runner'`,
    );
  });
});

describe("toolInstallDirs", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "iw-pipx-")));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("names the pipx venv and shim directories that exist", () => {
    const venvs = join(root, "pipx");
    const bin = join(root, "pipx_bin");
    mkdirSync(venvs);
    mkdirSync(bin);
    expect(new Set(toolInstallDirs({ PIPX_HOME: venvs, PIPX_BIN_DIR: bin }, []))).toEqual(
      new Set([venvs, bin]),
    );
  });

  it("skips unset, relative, missing and file entries, and those in or around a workspace", () => {
    const workspace = join(root, "repo");
    mkdirSync(join(workspace, "venvs"), { recursive: true });
    const file = join(root, "a-file");
    writeFileSync(file, "x");
    expect(toolInstallDirs({}, [])).toEqual([]);
    expect(toolInstallDirs({ PIPX_HOME: "pipx", PIPX_BIN_DIR: join(root, "missing") }, [])).toEqual(
      [],
    );
    expect(toolInstallDirs({ PIPX_HOME: file }, [])).toEqual([]);
    expect(toolInstallDirs({ PIPX_HOME: join(workspace, "venvs") }, [workspace])).toEqual([]);
    expect(toolInstallDirs({ PIPX_HOME: root }, [workspace])).toEqual([]);
  });
});

describe("within", () => {
  it("is true for the directory itself and what is below it, false for a prefix sibling", () => {
    expect(within("/a/b", "/a/b")).toBe(true);
    expect(within("/a/b/c", "/a/b")).toBe(true);
    expect(within("/a/bc", "/a/b")).toBe(false);
    expect(within("/a", "/a/b")).toBe(false);
  });
});

describe("harnessAssets", () => {
  let tempDir: string;
  beforeEach(() => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "iw-assets-")));
  });
  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  const touch = (...parts: string[]) => {
    const file = join(tempDir, ...parts);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "x");
    return file;
  };

  it("finds the hook scripts, the flag settings, the write policy and the gate plugin", () => {
    const gate = touch("arkwarden-pretool-gate.mjs");
    const stop = touch("arkwarden-stop-hook.sh");
    const settings = touch("arkwarden-claude-settings.json");
    const policy = touch("arkwarden-write-policy.json");
    const plugin = touch(".config", "opencode", "plugin", "arkwarden-subagent-gate.ts");
    const mcp = touch(".claude", "mcp.json");
    expect(new Set(harnessAssets(tempDir))).toEqual(
      new Set([gate, stop, settings, policy, plugin, mcp]),
    );
  });

  it("leaves the files the agent edits, and the run's own outputs, writable", () => {
    touch("arkwarden-learnings.md");
    touch("arkwarden-summary.md");
    touch("arkwarden-evidence.json");
    touch("arkwarden-vex.cdx.json");
    touch("arkwarden-oscal.json");
    expect(harnessAssets(tempDir)).toEqual([]);
  });

  it("leaves files without the product prefix, and subdirectories, alone", () => {
    touch("notes.txt");
    touch("pm-bin", "arkwarden-not-a-direct-child");
    mkdirSync(join(tempDir, "arkwarden-a-directory"));
    expect(harnessAssets(tempDir)).toEqual([]);
  });

  it("yields nothing for a temp dir that does not exist", () => {
    expect(harnessAssets(join(tempDir, "missing"))).toEqual([]);
  });
});

describe("harnessPrivateDirs and hideCommands", () => {
  let tempDir: string;
  beforeEach(() => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "iw-private-")));
  });
  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("finds the askpass directories, and nothing else, under the temp dir", () => {
    const askpass = mkdtempSync(join(tempDir, ASKPASS_DIR_PREFIX));
    mkdirSync(join(tempDir, "arkwarden-other"));
    writeFileSync(join(tempDir, `${ASKPASS_DIR_PREFIX}file`), "x");
    expect(harnessPrivateDirs(tempDir)).toEqual([askpass]);
    expect(harnessPrivateDirs(join(tempDir, "missing"))).toEqual([]);
  });

  it("covers each directory with an empty tmpfs and fails the launch when it cannot", () => {
    const script = hideCommands(["/tmp/run/arkwarden-askpass-ab", "relative"], "/usr/bin/mount");
    expect(script).toBe(
      "[ ! -d '/tmp/run/arkwarden-askpass-ab' ] || '/usr/bin/mount' -t tmpfs tmpfs '/tmp/run/arkwarden-askpass-ab' 2>/dev/null || " +
        "{ echo 'the sandbox could not hide /tmp/run/arkwarden-askpass-ab, so the shell was not started' >&2; exit 125; };",
    );
    expect(hideCommands([], "/usr/bin/mount")).toBe("");
  });
});

describe("writablePathDirs", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "iw-pathdirs-")));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const dir = (name: string, mode: number) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    chmodSync(path, mode);
    return path;
  };

  // "root-controlled" is decided from the mode here: nobody but the owner may write
  const probe = {
    isRootControlled: (path: string) => path.endsWith("closed"),
  };

  it("returns the PATH directories the sandboxed user could write into", () => {
    const open = dir("usr-local-bin", 0o777);
    const closed = dir("closed", 0o755);
    expect(writablePathDirs(`${open}:${closed}`, [], probe)).toEqual([open]);
  });

  it("leaves the checkout and the run's temp dir writable, whatever is on PATH", () => {
    const workspace = dir("repo", 0o777);
    const bin = dir(join("repo", "node_modules", ".bin"), 0o777);
    const temp = dir("temp", 0o777);
    const shim = dir(join("temp", "pm-bin"), 0o777);
    const open = dir("elsewhere", 0o777);
    expect(writablePathDirs([bin, shim, open].join(":"), [workspace, temp], probe)).toEqual([open]);
  });

  it("skips relative entries, empty entries, missing directories and files, and repeats", () => {
    const open = dir("open", 0o777);
    const file = join(root, "a-file");
    writeFileSync(file, "x");
    expect(
      writablePathDirs(`:relative/bin:${join(root, "missing")}:${open}:${open}`, [], probe),
    ).toEqual([open]);
    // a file named on PATH is not a directory to seal
    expect(writablePathDirs(file, [], { isRootControlled: () => false })).toEqual([]);
  });

  it("is empty for an unset PATH", () => {
    expect(writablePathDirs(undefined, [], probe)).toEqual([]);
  });
});

describe("configSealPaths and prepareConfigSeal", () => {
  let tempDir: string;
  beforeEach(() => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "iw-config-")));
  });
  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("names every config tree either harness reads hooks, plugins or MCP settings from", () => {
    expect(new Set(configSealPaths(tempDir))).toEqual(
      new Set(
        [
          ".config/opencode",
          ".config/claude",
          ".config/git",
          ".claude",
          ".opencode",
          ".agents",
          ".local/share/opencode",
          ".cache/opencode",
          ".claude.json",
          ".gitconfig",
        ].map((rel) => join(tempDir, rel)),
      ),
    );
  });

  it("creates the trees and the user configs, so each can be sealed before the harness writes", () => {
    prepareConfigSeal(tempDir);
    for (const path of configSealPaths(tempDir)) {
      const isFile = path.endsWith(".claude.json") || path.endsWith(".gitconfig");
      expect(isFile ? statSync(path).isFile() : statSync(path).isDirectory()).toBe(true);
    }
    expect(readFileSync(join(tempDir, ".claude.json"), "utf8").trim()).toBe("{}");
    // an empty git config: it sets nothing, and nothing the shell writes can reach it
    expect(readFileSync(join(tempDir, ".gitconfig"), "utf8")).toBe("");
  });

  it("never replaces what the harness already wrote", () => {
    mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(join(tempDir, ".claude", "mcp.json"), "mine");
    writeFileSync(join(tempDir, ".claude.json"), '{"a":1}');
    prepareConfigSeal(tempDir);
    expect(readFileSync(join(tempDir, ".claude", "mcp.json"), "utf8")).toBe("mine");
    expect(readFileSync(join(tempDir, ".claude.json"), "utf8")).toBe('{"a":1}');
  });

  it("creates nothing when the temp dir is missing", () => {
    const missing = join(tempDir, "missing");
    prepareConfigSeal(missing);
    expect(() => statSync(missing)).toThrow();
  });

  it("fails closed when a tree is a symlink, and still prepares the others", () => {
    const elsewhere = join(tempDir, "..", `${basename(tempDir)}-elsewhere`);
    mkdirSync(elsewhere, { recursive: true });
    try {
      symlinkSync(elsewhere, join(tempDir, ".claude"));
      expect(() => prepareConfigSeal(tempDir)).toThrow(/\.claude: not a real directory/);
      // each path has its own try: the failure did not skip the ones after it
      for (const rel of [".opencode", ".agents", join(".cache", "opencode")]) {
        expect(statSync(join(tempDir, rel)).isDirectory()).toBe(true);
      }
      expect(statSync(join(tempDir, ".claude.json")).isFile()).toBe(true);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("fails closed when a tree is reached through a symlinked parent", () => {
    const elsewhere = join(tempDir, "..", `${basename(tempDir)}-elsewhere`);
    mkdirSync(elsewhere, { recursive: true });
    try {
      symlinkSync(elsewhere, join(tempDir, ".config"));
      expect(() => prepareConfigSeal(tempDir)).toThrow(/reached through a symlink/);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("fails closed when a tree is a file, or the Claude config is a symlink or a directory", () => {
    writeFileSync(join(tempDir, ".agents"), "x");
    expect(() => prepareConfigSeal(tempDir)).toThrow(/\.agents: not a real directory/);
    rmSync(join(tempDir, ".agents"));
    // the failed call above still created the Claude config; start that case clean
    rmSync(join(tempDir, ".claude.json"), { force: true });

    writeFileSync(join(tempDir, "target.json"), "{}");
    symlinkSync(join(tempDir, "target.json"), join(tempDir, ".claude.json"));
    expect(() => prepareConfigSeal(tempDir)).toThrow(/\.claude\.json: not a real file/);
    rmSync(join(tempDir, ".claude.json"));

    mkdirSync(join(tempDir, ".claude.json"));
    expect(() => prepareConfigSeal(tempDir)).toThrow(/\.claude\.json: not a real file/);
  });

  it("fails closed when a tree cannot be created", () => {
    // `.cache` is a file, so `.cache/opencode` can never exist
    writeFileSync(join(tempDir, ".cache"), "x");
    expect(() => prepareConfigSeal(tempDir)).toThrow(/\.cache\/opencode: cannot create/);
    expect(statSync(join(tempDir, ".claude")).isDirectory()).toBe(true);
  });

  it("seals trees that sit outside the files the agent is meant to write", () => {
    // the allow-list (learnings, summary, evidence, ...) lives directly in the temp dir:
    // no sealed path is that file, holds it or sits above it
    for (const name of [LEARNINGS_FILE, SUMMARY_FILE, EVIDENCE_FILE]) {
      const file = join(tempDir, name);
      for (const sealed of configSealPaths(tempDir)) {
        expect(file === sealed || file.startsWith(`${sealed}/`)).toBe(false);
      }
    }
  });
});

describe("tempDirPathEntries", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "iw-temppath-")));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("returns every PATH entry strictly inside the temp dir, not just the shim dir", () => {
    const temp = join(root, "temp");
    const shim = join(temp, "pm-bin");
    const other = join(temp, "tools", "bin");
    const outside = join(root, "elsewhere");
    for (const dir of [shim, other, outside]) mkdirSync(dir, { recursive: true });
    expect(tempDirPathEntries([shim, outside, other, shim].join(":"), temp).sort()).toEqual(
      [other, shim].sort(),
    );
  });

  it("leaves the temp dir itself, relative entries, missing ones outside it and an unset PATH alone", () => {
    const temp = join(root, "temp");
    mkdirSync(temp, { recursive: true });
    const outsideMissing = join(root, "missing");
    expect(tempDirPathEntries(`${temp}:bin:${outsideMissing}:`, temp)).toEqual([]);
    expect(tempDirPathEntries(undefined, temp)).toEqual([]);
    // a missing entry elsewhere is not ours to create
    expect(() => statSync(outsideMissing)).toThrow();
  });

  it("creates a PATH entry under the temp dir that does not exist yet, then seals it", () => {
    const temp = join(root, "temp");
    mkdirSync(temp, { recursive: true });
    const later = join(temp, "setup", "bin");
    // without this the shell could create it and plant programs for the next spawn to find
    expect(tempDirPathEntries(`${later}:/usr/bin`, temp)).toEqual([later]);
    expect(statSync(later).isDirectory()).toBe(true);
  });

  it("refuses a PATH entry under the temp dir that cannot be a directory", () => {
    const temp = join(root, "temp");
    mkdirSync(temp, { recursive: true });
    const file = join(temp, "a-file");
    writeFileSync(file, "x");
    // a file there could be replaced by a directory of programs, so it is not skipped
    expect(() => tempDirPathEntries(file, temp)).toThrow(/not a directory/);
    expect(() => tempDirPathEntries(join(file, "bin"), temp)).toThrow();
  });

  it("follows a symlink out of the temp dir and into it by real path", () => {
    const temp = join(root, "temp");
    const real = join(temp, "real-bin");
    const outside = join(root, "outside");
    mkdirSync(real, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(real, join(root, "link-in"));
    symlinkSync(outside, join(temp, "link-out"));
    expect(tempDirPathEntries(`${join(root, "link-in")}:${join(temp, "link-out")}`, temp)).toEqual([
      real,
    ]);
  });
});

describe("actionRootDirs", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "iw-actionroot-")));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const action = () => {
    const dir = join(root, "_actions", "arkwarden-io", "arkwarden-refactor", "abc123");
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}");
    writeFileSync(join(dir, "src", "entry.ts"), "");
    return dir;
  };

  it("takes GITHUB_ACTION_PATH, including its node_modules", () => {
    const dir = action();
    expect(actionRootDirs(dir, undefined, [])).toEqual([dir]);
  });

  it("finds the package root above the entry module when GITHUB_ACTION_PATH is unset", () => {
    const dir = action();
    expect(actionRootDirs(undefined, join(dir, "src", "entry.ts"), [])).toEqual([dir]);
  });

  it("names the root once when both point at it, and the entry's directory without a package.json", () => {
    const dir = action();
    expect(actionRootDirs(dir, join(dir, "src", "entry.ts"), [])).toEqual([dir]);
    const bare = join(root, "bare");
    mkdirSync(bare, { recursive: true });
    expect(
      actionRootDirs(undefined, join(bare, "cli.mjs"), [], { hasPackageJson: () => false }),
    ).toEqual([bare]);
  });

  it("leaves a root that is, holds or sits inside the checkout or temp dir writable", () => {
    const dir = action();
    expect(actionRootDirs(dir, undefined, [dir])).toEqual([]);
    expect(actionRootDirs(dir, undefined, [join(dir, "src")])).toEqual([]);
    expect(actionRootDirs(dir, undefined, [root])).toEqual([]);
  });

  it("skips relative and missing paths", () => {
    expect(actionRootDirs("relative/dir", "entry.ts", [])).toEqual([]);
    expect(actionRootDirs(join(root, "missing"), undefined, [])).toEqual([]);
  });
});

describe("harness assets written under a temp dir an earlier sandbox could write", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "arkwarden-harness-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("prepareHarnessSeal pre-creates each name so every launch seals it from the start", () => {
    prepareHarnessSeal(dir, ["arkwarden-stop-hook.sh", "arkwarden-pretool-gate.mjs"]);
    expect(harnessAssets(dir).sort()).toEqual([
      join(dir, "arkwarden-pretool-gate.mjs"),
      join(dir, "arkwarden-stop-hook.sh"),
    ]);
  });

  it("prepareHarnessSeal keeps a regular file already there and refuses a planted symlink", () => {
    writeFileSync(join(dir, "arkwarden-a"), "x");
    prepareHarnessSeal(dir, ["arkwarden-a"]);
    expect(readFileSync(join(dir, "arkwarden-a"), "utf8")).toBe("x");
    symlinkSync("/etc/passwd", join(dir, "arkwarden-b"));
    expect(() => prepareHarnessSeal(dir, ["arkwarden-b"])).toThrow(/not a regular file/);
  });

  it("writeHarnessFile writes the pre-created file in place and sets its mode", () => {
    prepareHarnessSeal(dir, ["arkwarden-stop-hook.sh"]);
    const path = join(dir, "arkwarden-stop-hook.sh");
    const before = statSync(path).ino;
    writeHarnessFile(path, "#!/bin/sh\n", 0o755);
    expect(readFileSync(path, "utf8")).toBe("#!/bin/sh\n");
    expect(statSync(path).ino).toBe(before);
    expect(statSync(path).mode & 0o777).toBe(0o755);
  });

  it("writeHarnessFile tightens the mode of an existing, looser file", () => {
    const path = join(dir, "arkwarden-loose.json");
    writeFileSync(path, "old");
    chmodSync(path, 0o666);
    writeHarnessFile(path, "{}", 0o600);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).toBe("{}");
  });

  it("writeHarnessFile creates the file when nothing was pre-created", () => {
    const path = join(dir, "arkwarden-new.json");
    writeHarnessFile(path, "{}", 0o644);
    expect(readFileSync(path, "utf8")).toBe("{}");
  });

  it("writeHarnessFile does not write through a symlink planted at the name", () => {
    const outside = join(dir, "outside.txt");
    writeFileSync(outside, "keep");
    const path = join(dir, "arkwarden-gate.mjs");
    symlinkSync(outside, path);
    expect(() => writeHarnessFile(path, "evil", 0o755)).toThrow();
    expect(readFileSync(outside, "utf8")).toBe("keep");
  });

  it("writeHarnessFile refuses a hardlink to another file and leaves that file alone", () => {
    const shared = join(dir, "tracked.tf");
    writeFileSync(shared, "resource {}");
    const path = join(dir, "arkwarden-gate.mjs");
    linkSync(shared, path);
    expect(() => writeHarnessFile(path, "evil", 0o755)).toThrow(/more than one link/);
    expect(readFileSync(shared, "utf8")).toBe("resource {}");
  });

  describe("writes confined to a root", () => {
    let root: string;
    let outside: string;
    beforeEach(() => {
      root = join(dir, "workspace");
      outside = join(dir, "outside");
      mkdirSync(root);
      mkdirSync(outside);
    });

    it("writes a nested file under the root, creating its directories", () => {
      const nested = join(root, "compliance", "deep");
      mkdirWithin(root, nested);
      writeHarnessFile(join(nested, "a.json"), "{}", 0o644, root);
      expect(readFileSync(join(nested, "a.json"), "utf8")).toBe("{}");
    });

    it("rewrites an existing file under the root in place", () => {
      mkdirSync(join(root, "compliance"));
      const path = join(root, "compliance", "a.json");
      writeFileSync(path, "old");
      writeHarnessFile(path, "new", 0o644, root);
      expect(readFileSync(path, "utf8")).toBe("new");
    });

    it("follows a link that stays inside the root", () => {
      mkdirSync(join(root, "real"));
      symlinkSync(join(root, "real"), join(root, "compliance"));
      writeHarnessFile(join(root, "compliance", "a.json"), "{}", 0o644, root);
      expect(readFileSync(join(root, "real", "a.json"), "utf8")).toBe("{}");
    });

    it("refuses a parent directory swapped for a link out of the root and leaves the outside file alone", () => {
      writeFileSync(join(outside, "a.json"), "keep");
      symlinkSync(outside, join(root, "compliance"));
      expect(() =>
        writeHarnessFile(join(root, "compliance", "a.json"), "evil", 0o644, root),
      ).toThrow(/outside the workspace/);
      expect(readFileSync(join(outside, "a.json"), "utf8")).toBe("keep");
    });

    it("refuses a nested parent link and creates nothing outside", () => {
      mkdirSync(join(root, "compliance"));
      symlinkSync(outside, join(root, "compliance", "sub"));
      expect(() =>
        writeHarnessFile(join(root, "compliance", "sub", "new.json"), "evil", 0o644, root),
      ).toThrow(/outside the workspace/);
      expect(existsSync(join(outside, "new.json"))).toBe(false);
    });

    it("refuses a path whose parent lies outside the root", () => {
      expect(() => writeHarnessFile(join(outside, "a.json"), "evil", 0o644, root)).toThrow(
        /outside the workspace/,
      );
      expect(existsSync(join(outside, "a.json"))).toBe(false);
    });

    it("does not create directories through a link out of the root", () => {
      symlinkSync(outside, join(root, "compliance"));
      expect(() => mkdirWithin(root, join(root, "compliance", "made"))).toThrow(
        /outside the workspace/,
      );
      expect(existsSync(join(outside, "made"))).toBe(false);
    });

    it("refuses a directory outside the root", () => {
      expect(() => mkdirWithin(root, join(outside, "made"))).toThrow(/outside the workspace/);
      expect(existsSync(join(outside, "made"))).toBe(false);
    });

    it("accepts a workspace root reached through a symlink, whichever name the paths use", () => {
      const linkedRoot = join(dir, "linked-workspace");
      symlinkSync(root, linkedRoot);
      const nested = join(linkedRoot, "compliance", "deep");
      mkdirWithin(linkedRoot, nested);
      writeHarnessFile(join(nested, "a.json"), "{}", 0o644, linkedRoot);
      expect(readFileSync(join(root, "compliance", "deep", "a.json"), "utf8")).toBe("{}");
      // the same tree named by its real path while the root is the link
      const real = join(root, "compliance", "real");
      mkdirWithin(linkedRoot, real);
      writeHarnessFile(join(real, "b.json"), "{}", 0o644, linkedRoot);
      expect(readFileSync(join(real, "b.json"), "utf8")).toBe("{}");
    });

    it("still refuses a link planted inside a root that is itself reached through a link", () => {
      const linkedRoot = join(dir, "linked-workspace");
      symlinkSync(root, linkedRoot);
      symlinkSync(outside, join(root, "compliance"));
      expect(() => mkdirWithin(linkedRoot, join(linkedRoot, "compliance", "made"))).toThrow(
        /outside the workspace/,
      );
      expect(existsSync(join(outside, "made"))).toBe(false);
      expect(() =>
        writeHarnessFile(join(linkedRoot, "compliance", "a.json"), "evil", 0o644, linkedRoot),
      ).toThrow(/outside the workspace/);
      expect(existsSync(join(outside, "a.json"))).toBe(false);
    });
  });

  it("writeToolOutputFile creates the named file when it is free", () => {
    const path = writeToolOutputFile(dir, "commit-abc1234.diff", "diff");
    expect(path).toBe(join(dir, "commit-abc1234.diff"));
    expect(readFileSync(path, "utf8")).toBe("diff");
  });

  it("writeToolOutputFile never writes through a symlink planted at the name", () => {
    const outside = join(dir, "arkwarden-gate.mjs");
    writeFileSync(outside, "keep");
    symlinkSync(outside, join(dir, "commit-abc1234.diff"));
    const path = writeToolOutputFile(dir, "commit-abc1234.diff", "## Files (1)");
    expect(readFileSync(outside, "utf8")).toBe("keep");
    expect(path).not.toBe(join(dir, "commit-abc1234.diff"));
    expect(path).toMatch(/commit-abc1234-[0-9a-f]{12}\.diff$/);
    expect(readFileSync(path, "utf8")).toBe("## Files (1)");
  });

  it("writeToolOutputFile does not follow a dangling link or reuse an existing file", () => {
    symlinkSync(join(dir, "not-there"), join(dir, "a.md"));
    const first = writeToolOutputFile(dir, "a.md", "one");
    expect(existsSync(join(dir, "not-there"))).toBe(false);
    writeFileSync(join(dir, "b.md"), "taken");
    const second = writeToolOutputFile(dir, "b.md", "two");
    expect(readFileSync(join(dir, "b.md"), "utf8")).toBe("taken");
    expect(readFileSync(first, "utf8")).toBe("one");
    expect(readFileSync(second, "utf8")).toBe("two");
  });
});

describe("privateHomeCommands", () => {
  it("mounts a tmpfs owned by the command's user over the home, and ends the launch if it cannot", () => {
    const script = privateHomeCommands("/tmp/tool-home-ab12", "/usr/bin/mount", {
      uid: 1001,
      gid: 121,
    });
    expect(script).toContain(
      "'/usr/bin/mount' -t tmpfs -o mode=0700,uid=1001,gid=121 tmpfs '/tmp/tool-home-ab12' ||",
    );
    expect(script).toContain("exit 125");
    expect(script).toContain("so it was not started");
  });

  it("quotes a path with a quote in it", () => {
    expect(privateHomeCommands("/tmp/a'b", "/usr/bin/mount", { uid: 1, gid: 1 })).toContain(
      "tmpfs '/tmp/a'\\''b' ||",
    );
  });
});
