import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_TF_FILE_BYTES, readTextCapped, walkFilesBySuffixDetailed } from "#app/mcp/modules";
import { discoverTerraformRoots } from "#app/mcp/roots";
import { localModuleClosure } from "#app/mcp/terraform/localModules";
import { resolveRoots } from "#app/mcp/terraform/paths";
import { treeHash } from "#app/mcp/terraform/scannerCache";
import { readTfTree, readTfvarsTree } from "#app/mcp/terraform/tree";
import { treeLayout } from "#app/mcp/terraform/treeLayout";
import { TreeSnapshot, type TreeSnapshotIo } from "#app/mcp/treeSnapshot";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const cwd = mkdtempSync(join(tmpdir(), "iw-snapshot-"));
  dirs.push(cwd);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, rel)), { recursive: true });
    writeFileSync(join(cwd, rel), text);
  }
  return cwd;
}

/** A snapshot over the real file system that counts what it asks of it. */
function counting() {
  const walks: string[] = [];
  const reads = new Map<string, number>();
  const stats = new Map<string, number>();
  const lists: string[] = [];
  const io: TreeSnapshotIo = {
    walk: (cwd, suffix, maxDepth, cap) => {
      walks.push(typeof suffix === "string" ? suffix : suffix.join("|"));
      return walkFilesBySuffixDetailed(cwd, suffix, maxDepth, cap);
    },
    size: (path) => {
      stats.set(path, (stats.get(path) ?? 0) + 1);
      try {
        return statSync(path).size;
      } catch {
        return null;
      }
    },
    read: (path) => {
      reads.set(path, (reads.get(path) ?? 0) + 1);
      try {
        return readFileSync(path);
      } catch {
        return null;
      }
    },
    list: (dir) => {
      lists.push(dir);
      try {
        return readdirSync(dir);
      } catch {
        return null;
      }
    },
    isFile: (path) => statSync(path).isFile(),
  };
  return { snap: new TreeSnapshot(io), walks, reads, stats, lists };
}

describe("TreeSnapshot", () => {
  it("walks a suffix once however often it is asked", () => {
    const cwd = tree({ "main.tf": "", "sub/a.tf": "" });
    const { snap, walks } = counting();
    const first = snap.walk(cwd, ".tf");
    expect(snap.walk(cwd, ".tf")).toBe(first);
    expect(first.files).toEqual(["main.tf", "sub/a.tf"]);
    snap.walk(cwd, ".tfvars");
    snap.walk(cwd, ".tf", 3, 10); // other bounds are another question
    expect(walks).toEqual([".tf", ".tfvars", ".tf"]);
  });

  it("reads a file once for text, bytes and size together", () => {
    const cwd = tree({ "main.tf": "resource {}\n" });
    const path = join(cwd, "main.tf");
    const { snap, reads, stats } = counting();

    expect(snap.text(path)).toBe("resource {}\n");
    expect(snap.bytes(path)?.toString("utf8")).toBe("resource {}\n");
    expect(snap.text(path)).toBe("resource {}\n");
    expect(snap.size(path)).toBe(12);

    expect(reads.get(path)).toBe(1);
    expect(stats.get(path)).toBe(1);
  });

  it("answers as readTextCapped does: null when over the cap, unreadable or missing", () => {
    const cwd = tree({ "big.tf": "x".repeat(100), "ok.tf": "ok" });
    const { snap, reads } = counting();

    expect(snap.text(join(cwd, "big.tf"), 99)).toBeNull();
    expect(readTextCapped(join(cwd, "big.tf"), 99)).toBeNull();
    // refused on size alone: the file was never read
    expect(reads.get(join(cwd, "big.tf"))).toBeUndefined();
    // the same file under a larger cap is readable, and then held
    expect(snap.text(join(cwd, "big.tf"), 100)).toHaveLength(100);
    expect(snap.text(join(cwd, "missing.tf"))).toBeNull();
    expect(snap.bytes(join(cwd, "missing.tf"))).toBeNull();
    expect(snap.size(join(cwd, "missing.tf"))).toBeNull();
    expect(snap.text(join(cwd, "ok.tf"))).toBe(readTextCapped(join(cwd, "ok.tf")));
  });

  it("uses the per-file HCL limit unless told otherwise", () => {
    const cwd = tree({ "huge.tf": "x".repeat(MAX_TF_FILE_BYTES + 1) });
    const { snap } = counting();
    expect(snap.text(join(cwd, "huge.tf"))).toBeNull();
    expect(snap.text(join(cwd, "huge.tf"), Number.POSITIVE_INFINITY)).toHaveLength(
      MAX_TF_FILE_BYTES + 1,
    );
  });

  it("lists a directory's configuration files once, sorted, regular files only", () => {
    const cwd = tree({ "b.tf": "", "a.tf": "", "c.tf.json": "", "notes.md": "" });
    mkdirSync(join(cwd, "dir.tf"));
    const { snap, lists } = counting();
    const suffixes = [".tf", ".tf.json", ".tofu"];
    expect(snap.filesIn(cwd, suffixes)).toEqual([
      join(cwd, "a.tf"),
      join(cwd, "b.tf"),
      join(cwd, "c.tf.json"),
    ]);
    expect(snap.filesIn(cwd, suffixes)).toBe(snap.filesIn(cwd, suffixes));
    expect(lists).toEqual([cwd]);
  });

  it("skips a symlinked configuration file the way the tree walks do, broken or not", () => {
    const cwd = tree({ "a.tf": "", "real.tf": "" });
    symlinkSync(join(cwd, "nowhere.tf"), join(cwd, "dangling.tf"));
    symlinkSync(join(cwd, "real.tf"), join(cwd, "link.tf"));
    const snap = new TreeSnapshot();
    // a dangling link used to empty the whole listing, hiding every module call in the directory
    expect(snap.filesIn(cwd, [".tf"])).toEqual([join(cwd, "a.tf"), join(cwd, "real.tf")]);
    expect(walkFilesBySuffixDetailed(cwd, ".tf").files.sort()).toEqual(["a.tf", "real.tf"]);
  });

  it("reports a symlinked configuration file, and a tree holding one is never served a cached scan", () => {
    const cwd = tree({ "a.tf": "", "real.tf": "", "other.tf": "" });
    expect(walkFilesBySuffixDetailed(cwd, ".tf").symlinks).toBeUndefined();
    expect(treeHash(cwd, "x")).toBe(treeHash(cwd, "x"));
    symlinkSync(join(cwd, "real.tf"), join(cwd, "link.tf"));
    expect(walkFilesBySuffixDetailed(cwd, ".tf").symlinks).toEqual(["link.tf"]);
    // retargeting the link changes nothing the walk reads, so the key must not repeat at all
    expect(treeHash(cwd, "x")).not.toBe(treeHash(cwd, "x"));
  });

  it("lists nothing in a directory that does not exist", () => {
    const { snap } = counting();
    expect(snap.filesIn(join(tmpdir(), "iw-snapshot-nope"), [".tf"])).toEqual([]);
  });
});

describe("one snapshot across the scan's readers", () => {
  const files = {
    "main.tf":
      'provider "aws" {}\nmodule "net" {\n  source = "./modules/net"\n}\nvariable "env" {}\n',
    "modules/net/main.tf": 'variable "cidr" {}\n',
    "terraform.tfvars": 'env = "prod"\n',
    "envs/prod.tfvars": 'env = "prod"\n',
    ".tflint.hcl": "plugin {}\n",
    "other/main.tf.json": "{}",
  };

  it("reads and stats each file once, and walks each suffix once, for every reader", () => {
    const cwd = tree(files);
    const { snap, walks, reads, stats, lists } = counting();

    treeHash(cwd, "toolchain", [], snap);
    treeLayout(cwd, [], snap);
    const roots = resolveRoots(cwd, snap);
    for (const root of roots) localModuleClosure(root.absDir, snap);
    discoverTerraformRoots(cwd, snap);
    readTfTree(cwd, undefined, snap);
    readTfvarsTree(cwd, undefined, snap);

    for (const [path, n] of reads) expect(n, `${path} read`).toBe(1);
    for (const [path, n] of stats) expect(n, `${path} statted`).toBe(1);
    expect(new Set(walks).size, walks.join(" ")).toBe(walks.length);
    expect(new Set(lists).size, lists.join(" ")).toBe(lists.length);
    // and it did read the tree: the .tf files, the variable files and the lint config
    expect(reads.size).toBeGreaterThanOrEqual(5);
  });

  it("answers exactly as the readers do without one", () => {
    const cwd = tree(files);
    const { snap } = counting();

    expect(treeHash(cwd, "toolchain", [], snap)).toBe(treeHash(cwd, "toolchain"));
    expect(treeLayout(cwd, [], snap)).toEqual(treeLayout(cwd, []));
    expect(resolveRoots(cwd, snap)).toEqual(resolveRoots(cwd));
    expect(discoverTerraformRoots(cwd, snap)).toEqual(discoverTerraformRoots(cwd));
    expect(readTfTree(cwd, undefined, snap)).toEqual(readTfTree(cwd));
    expect(readTfvarsTree(cwd, undefined, snap)).toEqual(readTfvarsTree(cwd));
    expect(localModuleClosure(cwd, snap)).toEqual(localModuleClosure(cwd));
  });

  it("hashes a file too large to hold by streaming it, to the same digest", () => {
    const cwd = tree({ "main.tf": "x".repeat(MAX_TF_FILE_BYTES + 10) });
    const { snap, reads } = counting();
    expect(treeHash(cwd, "t", [], snap)).toBe(treeHash(cwd, "t"));
    expect(reads.size).toBe(0);
  });

  it("sees an edit in the next snapshot: it holds one scan, not the process", () => {
    const cwd = tree({ "main.tf": "# one\n" });
    const before = treeHash(cwd, "t", [], new TreeSnapshot());
    writeFileSync(join(cwd, "main.tf"), "# two\n");
    expect(treeHash(cwd, "t", [], new TreeSnapshot())).not.toBe(before);
  });
});
