import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FINGERPRINT_WALK_MAX_DEPTH,
  isUnfingerprintable,
  planTreeFingerprint,
  proofTreeFingerprint,
} from "#app/mcp/terraform/treeFingerprint";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "akw-tree-fp-"));
  dirs.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, body);
  }
  return dir;
}

describe("the tree fingerprints", () => {
  it("is stable for an unchanged, fully read tree and moves when a file does", () => {
    const dir = tree({ "main.tf": "a\n", "sub/vars.tfvars": "b\n" });
    const first = proofTreeFingerprint(dir);
    expect(isUnfingerprintable(first)).toBe(false);
    expect(proofTreeFingerprint(dir)).toBe(first);
    writeFileSync(join(dir, "main.tf"), "changed\n");
    expect(proofTreeFingerprint(dir)).not.toBe(first);
  });

  it("outside a git checkout, is unfingerprintable (and never equal to itself) when the fallback walk hit its depth bound", () => {
    const deep = `${"d/".repeat(FINGERPRINT_WALK_MAX_DEPTH + 4)}main.tf`;
    const dir = tree({ "main.tf": "a\n", [deep]: "hidden\n" });
    const a = proofTreeFingerprint(dir);
    expect(isUnfingerprintable(a)).toBe(true);
    // a stale proof recorded from a partial tree must not look fresh against another partial read
    expect(proofTreeFingerprint(dir)).not.toBe(a);
    expect(isUnfingerprintable(planTreeFingerprint(dir))).toBe(true);
  });

  it("is unfingerprintable when a matching file cannot be read", () => {
    const dir = tree({ "main.tf": "a\n", "locked.tf": "b\n" });
    chmodSync(join(dir, "locked.tf"), 0o000);
    try {
      // a process that bypasses file modes (root) reads it anyway: nothing to assert then
      const fp = proofTreeFingerprint(dir);
      if (process.getuid?.() !== 0) expect(isUnfingerprintable(fp)).toBe(true);
    } finally {
      chmodSync(join(dir, "locked.tf"), 0o600);
    }
  });
});

describe("the tree fingerprints in a git checkout", () => {
  function repo(files: Record<string, string>, gitignore?: string): string {
    const dir = tree(gitignore === undefined ? files : { ...files, ".gitignore": gitignore });
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    return dir;
  }

  it("reads a tree far deeper than the scanners' walk, so a monorepo's own source tree is no refusal", () => {
    // a Java-style source tree 12 levels down beside shallow Terraform: nothing Terraform there,
    // and the depth-8 walk still reported the tree as cut short
    const dir = repo({
      "infra/main.tf": "a\n",
      [`services/${"pkg/".repeat(12)}Thing.java`]: "class Thing {}\n",
    });
    const first = proofTreeFingerprint(dir);
    expect(isUnfingerprintable(first)).toBe(false);
    expect(proofTreeFingerprint(dir)).toBe(first);
  });

  it("sees a Terraform file deeper than the walk's depth bound, and moves when it is edited", () => {
    const deep = `${"d/".repeat(12)}main.tf`;
    const dir = repo({ "main.tf": "a\n", [deep]: "one\n" });
    const first = proofTreeFingerprint(dir);
    expect(isUnfingerprintable(first)).toBe(false);
    writeFileSync(join(dir, deep), "two\n");
    expect(proofTreeFingerprint(dir)).not.toBe(first);
  });

  it("is not cut short by the scanners' 2000-file cap", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 2100; i++) files[`m${i}.tf`] = `# ${i}\n`;
    const dir = repo(files);
    const first = proofTreeFingerprint(dir);
    expect(isUnfingerprintable(first)).toBe(false);
    writeFileSync(join(dir, "m2099.tf"), "# changed\n");
    expect(proofTreeFingerprint(dir)).not.toBe(first);
  });

  it("covers a tracked Terraform file in a directory the walk skips (a module vendored under .cache or vendor)", () => {
    const dir = repo({ "main.tf": "a\n", ".cache/mod/main.tf": "one\n" });
    const first = proofTreeFingerprint(dir);
    writeFileSync(join(dir, ".cache/mod/main.tf"), "two\n");
    expect(proofTreeFingerprint(dir)).not.toBe(first);
  });

  it("moves when a symlinked Terraform file is retargeted, though no file's own bytes changed", () => {
    const dir = repo({ "common/a.tf": "same\n", "common/b.tf": "same\n" });
    symlinkSync("../common/a.tf", join(dir, "main.tf"));
    execFileSync("git", ["add", "-A"], { cwd: dir });
    const first = proofTreeFingerprint(dir);
    expect(isUnfingerprintable(first)).toBe(false);
    rmSync(join(dir, "main.tf"));
    symlinkSync("../common/b.tf", join(dir, "main.tf"));
    expect(proofTreeFingerprint(dir)).not.toBe(first);
  });

  it("moves when the file a symlink names changes, wherever that file lives", () => {
    const target = join(tree({ "outside.txt": "one\n" }), "outside.txt");
    const dir = repo({ "main.tf": "a\n" });
    symlinkSync(target, join(dir, "linked.tf"));
    execFileSync("git", ["add", "-A"], { cwd: dir });
    const first = proofTreeFingerprint(dir);
    writeFileSync(target, "two\n");
    expect(proofTreeFingerprint(dir)).not.toBe(first);
  });

  it("does not read a file deleted from the working tree as an unreadable one", () => {
    const dir = repo({ "main.tf": "a\n", "old.tf": "b\n" });
    rmSync(join(dir, "old.tf"));
    const fp = proofTreeFingerprint(dir);
    expect(isUnfingerprintable(fp)).toBe(false);
    expect(proofTreeFingerprint(dir)).toBe(fp);
  });

  it("moves for a rename, a deletion and an addition", () => {
    const dir = repo({ "main.tf": "a\n" });
    const first = proofTreeFingerprint(dir);
    renameSync(join(dir, "main.tf"), join(dir, "other.tf"));
    const renamed = proofTreeFingerprint(dir);
    expect(renamed).not.toBe(first);
    writeFileSync(join(dir, "added.tf"), "b\n");
    expect(proofTreeFingerprint(dir)).not.toBe(renamed);
  });

  it("ignores a file git ignores (a gitignored lock file an init writes), which no commit carries", () => {
    const dir = repo({ "main.tf": "a\n" }, ".terraform.lock.hcl\n");
    const first = proofTreeFingerprint(dir);
    writeFileSync(join(dir, ".terraform.lock.hcl"), "provider\n");
    expect(proofTreeFingerprint(dir)).toBe(first);
  });

  it("moves for a lock file that is not ignored, but not for init's own output directory", () => {
    const dir = repo({ "main.tf": "a\n" });
    const first = proofTreeFingerprint(dir);
    mkdirSync(join(dir, ".terraform/modules/m"), { recursive: true });
    writeFileSync(join(dir, ".terraform/modules/m/main.tf"), "fetched\n");
    expect(proofTreeFingerprint(dir)).toBe(first);
    writeFileSync(join(dir, ".terraform.lock.hcl"), "provider\n");
    expect(proofTreeFingerprint(dir)).not.toBe(first);
    expect(planTreeFingerprint(dir)).toBe(planTreeFingerprint(dir));
  });

  const commit = (dir: string) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "c",
        "--allow-empty-message",
      ],
      { cwd: dir },
    );
  const innerRepo = (dir: string, files: Record<string, string>) => {
    const inner = join(dir, "modules/shared");
    mkdirSync(inner, { recursive: true });
    for (const [rel, body] of Object.entries(files)) writeFileSync(join(inner, rel), body);
    execFileSync("git", ["init", "-q"], { cwd: inner });
    execFileSync("git", ["add", "-A"], { cwd: inner });
    commit(inner);
    return inner;
  };

  it("reads the Terraform inside a submodule, which the parent lists as a single entry", () => {
    const dir = repo({ "main.tf": "a\n" });
    const inner = innerRepo(dir, { "main.tf": "one\n" });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    expect(execFileSync("git", ["ls-files", "-s"], { cwd: dir, encoding: "utf8" })).toMatch(
      /^160000 .*modules\/shared$/m,
    );
    const first = proofTreeFingerprint(dir);
    expect(isUnfingerprintable(first)).toBe(false);
    writeFileSync(join(inner, "main.tf"), "two\n");
    expect(proofTreeFingerprint(dir)).not.toBe(first);
  });

  it("moves when a submodule's recorded commit moves, though no file the parent reads did", () => {
    const dir = repo({ "main.tf": "a\n" });
    const inner = innerRepo(dir, { "README.md": "docs\n" });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    const first = proofTreeFingerprint(dir);
    commit(inner);
    execFileSync("git", ["add", "-A"], { cwd: dir });
    expect(proofTreeFingerprint(dir)).not.toBe(first);
  });

  it("reads the Terraform inside a nested repository nobody added to the parent", () => {
    const dir = repo({ "main.tf": "a\n" });
    const inner = innerRepo(dir, { "main.tf": "one\n" });
    const first = proofTreeFingerprint(dir);
    expect(isUnfingerprintable(first)).toBe(false);
    writeFileSync(join(inner, "main.tf"), "two\n");
    expect(proofTreeFingerprint(dir)).not.toBe(first);
  });

  it("reads an ignored variable file, which a plan reads though no commit carries it", () => {
    const dir = repo({ "main.tf": "a\n" }, "terraform.tfvars\nnode_modules/\n");
    writeFileSync(join(dir, "terraform.tfvars"), "n = 1\n");
    const first = proofTreeFingerprint(dir);
    expect(planTreeFingerprint(dir)).not.toBe(planTreeFingerprint(repo({ "main.tf": "a\n" })));
    writeFileSync(join(dir, "terraform.tfvars"), "n = 2\n");
    expect(proofTreeFingerprint(dir)).not.toBe(first);
    expect(planTreeFingerprint(dir)).not.toBe(first);
  });

  it("ignores an ignored Terraform file inside a tool directory", () => {
    const dir = repo({ "main.tf": "a\n" }, ".terraform/\nnode_modules/\n");
    const first = proofTreeFingerprint(dir);
    mkdirSync(join(dir, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(dir, "node_modules/pkg/main.tf"), "x\n");
    mkdirSync(join(dir, ".terraform/modules/m"), { recursive: true });
    writeFileSync(join(dir, ".terraform/modules/m/main.tf"), "x\n");
    expect(proofTreeFingerprint(dir)).toBe(first);
  });

  // a command git would run if it read this repository's configuration: it leaves a marker behind
  const plant = (repoDir: string, marker: string) =>
    appendFileSync(join(repoDir, ".git/config"), `[core]\n\tfsmonitor = touch ${marker}; echo\n`);

  it("never runs git inside a nested repository, whose own config a pull request can plant", () => {
    const dir = repo({ "main.tf": "a\n" });
    const inner = innerRepo(dir, { "main.tf": "one\n" });
    const marker = join(tree({ "x.txt": "" }), "ran-nested");
    plant(inner, marker);
    const first = proofTreeFingerprint(dir);
    expect(existsSync(marker)).toBe(false);
    // and the nested repository's Terraform is still read, from disk
    writeFileSync(join(inner, "main.tf"), "two\n");
    expect(proofTreeFingerprint(dir)).not.toBe(first);
    expect(existsSync(marker)).toBe(false);
  });

  it("never runs git inside a submodule", () => {
    const dir = repo({ "main.tf": "a\n" });
    const inner = innerRepo(dir, { "main.tf": "one\n" });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    const marker = join(tree({ "x.txt": "" }), "ran-submodule");
    plant(inner, marker);
    proofTreeFingerprint(dir);
    expect(existsSync(marker)).toBe(false);
  });

  it("starts git with the configuration keys that run a program switched off", () => {
    const dir = repo({ "main.tf": "a\n" });
    const marker = join(tree({ "x.txt": "" }), "ran-top");
    plant(dir, marker);
    proofTreeFingerprint(dir);
    planTreeFingerprint(dir);
    expect(existsSync(marker)).toBe(false);
  });

  it("tells two trees apart when a file body carries the record delimiter", () => {
    const one = repo({ "a.tf": "X\u0000b.tf\u0000Y" });
    const two = repo({ "a.tf": "X", "b.tf": "Y" });
    expect(proofTreeFingerprint(one)).not.toBe(proofTreeFingerprint(two));
  });

  it("tells apart two files that differ only in invalid UTF-8", () => {
    const dir = repo({ "main.tf": "a\n" });
    writeFileSync(join(dir, "main.tf"), Buffer.from([0x61, 0xff, 0x0a]));
    const first = proofTreeFingerprint(dir);
    writeFileSync(join(dir, "main.tf"), Buffer.from([0x61, 0xfe, 0x0a]));
    expect(proofTreeFingerprint(dir)).not.toBe(first);
  });
});
