import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildOpencodeSubagentGateSource,
  skipOpencodePluginInstall,
} from "#app/agents/opencodePlugin";

describe("skipOpencodePluginInstall", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "arkwarden-opencode-config-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // opencode skips its own install when node_modules exists and the lockfile's root names
  // every dependency package.json declares, so that is exactly what must be on disk
  it("leaves node_modules and a lockfile that names every declared dependency", () => {
    skipOpencodePluginInstall(dir);
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const declared = Object.keys(manifest.dependencies);
    const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
    expect(existsSync(join(dir, "node_modules"))).toBe(true);
    expect(declared).toEqual(["@opencode-ai/plugin"]);
    expect(Object.keys(lock.packages[""].dependencies)).toEqual(declared);
  });
});

describe("native file tools and links that leave the checkout", () => {
  let base: string;
  let repo: string;
  let hook: (input: object, output: object) => Promise<void>;

  beforeAll(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "arkwarden-fence-")));
    repo = join(base, "repo");
    const run = join(base, "run");
    const outside = join(base, "outside");
    const toolOutput = join(base, "data", "tool-output");
    for (const dir of [repo, run, outside, join(repo, ".git")]) mkdirSync(dir);
    mkdirSync(toolOutput, { recursive: true });
    writeFileSync(join(toolOutput, "tool_1"), "");
    writeFileSync(join(base, "data", "auth.json"), "");
    writeFileSync(join(outside, "marker"), "marker");
    writeFileSync(join(repo, "main.tf"), "");
    writeFileSync(join(repo, ".git", "config"), "");
    writeFileSync(join(run, "pr.diff"), "");
    symlinkSync(join(outside, "marker"), join(repo, "notes.txt"));
    symlinkSync(outside, join(repo, "shared"));
    symlinkSync(join(outside, "missing"), join(repo, "dangling"));
    symlinkSync(join(repo, ".git", "config"), join(repo, "settings"));
    symlinkSync("/proc/self/environ", join(repo, "env"));
    const pluginPath = join(base, "gate.ts");
    writeFileSync(
      pluginPath,
      buildOpencodeSubagentGateSource([], join(run, "none.json"), undefined, [], {
        roots: [repo, run],
        readRoots: [toolOutput],
        readDeny: [".git/config"],
        writeDeny: [".git", ".git/*"],
      }),
    );
    const plugin = await import(pathToFileURL(pluginPath).href);
    hook = (await plugin.default())["tool.execute.before"];
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  const resolved = (args: object) => JSON.parse(JSON.stringify(args).replaceAll("$R", repo));
  /** as opencode runs it: from the checkout */
  const call = async (tool: string, args: object) => {
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(repo);
    try {
      await hook({ tool, sessionID: "s" }, { args: resolved(args) });
    } finally {
      cwd.mockRestore();
    }
  };

  it.each([
    ["read", { filePath: "$R/notes.txt" }],
    ["read", { filePath: "shared/marker" }],
    ["read", { filePath: "$R/env" }],
    ["read", { filePath: "$R/dangling" }],
    ["read", { filePath: "$R/settings" }],
    ["grep", { pattern: "x", path: "$R/shared" }],
    ["glob", { pattern: "*", path: "$R/shared" }],
    ["list", { path: "$R/shared" }],
    ["write", { filePath: "$R/notes.txt" }],
    ["edit", { filePath: "$R/shared/new.tf" }],
    ["apply_patch", { patchText: "*** Begin Patch\n*** Add File: shared/new.tf\n+x\n" }],
    ["apply_patch", { patchText: "no headers" }],
    ["read", { filePath: "../data/auth.json" }],
    ["write", { filePath: "../data/tool-output/tool_1" }],
  ])("refuses %s %j", async (tool, args) => {
    await expect(call(tool, args)).rejects.toThrow(/workspace fence/);
  });

  it.each([
    ["read", { filePath: "$R/main.tf" }],
    ["read", { filePath: "../run/pr.diff" }],
    ["grep", { pattern: "x" }],
    ["read", { filePath: "../data/tool-output/tool_1" }],
    ["grep", { pattern: "x", path: "../data/tool-output" }],
    ["write", { filePath: "$R/new/file.tf" }],
  ])("allows %s %j", async (tool, args) => {
    await expect(call(tool, args)).resolves.toBeUndefined();
  });
});
