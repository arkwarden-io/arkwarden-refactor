import {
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
import { hideCommands } from "@arkwarden/sandbox/seal";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EVIDENCE_FILE, LEARNINGS_FILE, SUMMARY_FILE } from "#app/brand";
import {
  ASKPASS_DIR_PREFIX,
  configSealPaths,
  harnessAssets,
  harnessPrivateDirs,
  prepareConfigSeal,
} from "#app/mcp/harnessSeal";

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
