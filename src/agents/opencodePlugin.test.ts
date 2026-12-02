import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  skipOpencodePluginInstall,
  skipOpencodeProjectPluginInstall,
} from "#app/agents/opencodePlugin";

describe("skipOpencodePluginInstall", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "infraweaver-opencode-config-"));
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

describe("skipOpencodeProjectPluginInstall", () => {
  let repo: string;
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  const write = (rel: string, body: string): void => {
    mkdirSync(join(repo, rel, ".."), { recursive: true });
    writeFileSync(join(repo, rel), body);
  };
  const listing = (rel: string): string[] => readdirSync(join(repo, rel)).sort();

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "infraweaver-opencode-repo-"));
    git("init", "-q");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  // the customer's checkout must read the same afterwards: nothing to commit, nothing untracked
  const commitAll = (): void => {
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  };

  it("seeds a config-only .opencode directory, git ignores it, and removes it afterwards", () => {
    write(".opencode/agents/review.md", "---\ndescription: review\n---\n");
    commitAll();

    const undo = skipOpencodeProjectPluginInstall(repo);
    expect(existsSync(join(repo, ".opencode/node_modules"))).toBe(true);
    expect(existsSync(join(repo, ".opencode/package-lock.json"))).toBe(true);
    // nothing for a commit or a push to pick up, even with `git add -A`
    expect(git("status", "--porcelain")).toBe("");
    git("add", "-A");
    expect(git("diff", "--cached", "--name-only")).toBe("");

    undo();
    expect(listing(".opencode")).toEqual(["agents"]);
    expect(git("status", "--porcelain")).toBe("");
  });

  it.each(["package.json", "package-lock.json", "node_modules/x/index.js"])(
    "leaves a directory with its own %s alone",
    (file) => {
      write(`.opencode/${file}`, '{"dependencies":{"left-pad":"1.3.0"}}');
      write(".opencode/agents/a.md", "a");
      const before = listing(".opencode");
      skipOpencodeProjectPluginInstall(repo)();
      expect(listing(".opencode")).toEqual(before);
      expect(readFileSync(join(repo, `.opencode/${file}`), "utf8")).toBe(
        '{"dependencies":{"left-pad":"1.3.0"}}',
      );
    },
  );

  it.each(["plugin/mine.ts", "plugins/mine.js", "tool/mine.ts", "tools/mine.js"])(
    "leaves a directory with %s to opencode, which must install the SDK it imports",
    (file) => {
      write(`.opencode/${file}`, "export {};\n");
      const undo = skipOpencodeProjectPluginInstall(repo);
      expect(existsSync(join(repo, ".opencode/node_modules"))).toBe(false);
      expect(existsSync(join(repo, ".opencode/package.json"))).toBe(false);
      undo();
    },
  );

  it("uses the customer's own .gitignore when it already ignores the files, and keeps it", () => {
    write(".opencode/agents/a.md", "a");
    write(".opencode/.gitignore", "node_modules\npackage*.json\n");
    commitAll();

    const undo = skipOpencodeProjectPluginInstall(repo);
    expect(existsSync(join(repo, ".opencode/node_modules"))).toBe(true);
    expect(git("status", "--porcelain")).toBe("");
    undo();
    expect(listing(".opencode")).toEqual([".gitignore", "agents"]);
    expect(readFileSync(join(repo, ".opencode/.gitignore"), "utf8")).toBe(
      "node_modules\npackage*.json\n",
    );
  });

  it("writes nothing when the customer's .gitignore would leave a seeded file visible to git", () => {
    write(".opencode/agents/a.md", "a");
    write(".opencode/.gitignore", "*.log\n");
    commitAll();

    skipOpencodeProjectPluginInstall(repo);
    expect(listing(".opencode")).toEqual([".gitignore", "agents"]);
    expect(readFileSync(join(repo, ".opencode/.gitignore"), "utf8")).toBe("*.log\n");
    expect(git("status", "--porcelain")).toBe("");
  });

  it("writes nothing outside a git work tree, where nothing can be proven ignored", () => {
    rmSync(join(repo, ".git"), { recursive: true });
    write(".opencode/agents/a.md", "a");
    skipOpencodeProjectPluginInstall(repo);
    expect(listing(".opencode")).toEqual(["agents"]);
  });

  it("seeds the .opencode directory of each parent up to the repository root, and no further", () => {
    write(".opencode/agents/a.md", "a");
    write("services/api/.opencode/agents/b.md", "b");
    const outside = join(repo, "..", `${repo.split("/").pop()}-outside`);
    mkdirSync(join(outside, ".opencode"), { recursive: true });
    try {
      const undo = skipOpencodeProjectPluginInstall(join(repo, "services/api"));
      expect(existsSync(join(repo, ".opencode/node_modules"))).toBe(true);
      expect(existsSync(join(repo, "services/api/.opencode/node_modules"))).toBe(true);
      expect(readdirSync(join(outside, ".opencode"))).toEqual([]);
      undo();
      expect(listing(".opencode")).toEqual(["agents"]);
      expect(listing("services/api/.opencode")).toEqual(["agents"]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("does not write through a .opencode symlink", () => {
    const target = join(repo, "elsewhere");
    mkdirSync(target);
    symlinkSync(target, join(repo, ".opencode"));
    skipOpencodeProjectPluginInstall(repo);
    expect(readdirSync(target)).toEqual([]);
  });

  it("never writes through a dangling symlink where a seeded file would go", () => {
    const outside = mkdtempSync(join(tmpdir(), "infraweaver-opencode-outside-"));
    try {
      write(".opencode/agents/a.md", "x");
      symlinkSync(join(outside, "planted.json"), join(repo, ".opencode", "package.json"));
      skipOpencodeProjectPluginInstall(repo)();
      expect(readdirSync(outside)).toEqual([]);
      expect(lstatSync(join(repo, ".opencode", "package.json")).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("leaves a directory alone when its .gitignore is a symlink", () => {
    const outside = mkdtempSync(join(tmpdir(), "infraweaver-opencode-outside-"));
    try {
      write(".opencode/agents/a.md", "x");
      symlinkSync(join(outside, "ignore"), join(repo, ".opencode", ".gitignore"));
      skipOpencodeProjectPluginInstall(repo)();
      expect(readdirSync(outside)).toEqual([]);
      expect(listing(".opencode")).toEqual([".gitignore", "agents"]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("does nothing for a repository without a .opencode directory", () => {
    write("README.md", "x");
    skipOpencodeProjectPluginInstall(repo)();
    expect(listing(".")).toEqual([".git", "README.md"]);
  });
});
