import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_TF_TOTAL_BYTES, walkFilesBySuffixDetailed } from "#app/mcp/modules";
import { describeOversize, describeTruncation, readTfTree } from "#app/mcp/terraform/tree";

function makeTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "iw-tree-"));
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
  return dir;
}

/**
 * The point of these: before the walk could report being bounded, an estate
 * larger than the cap was scanned in part and described in full. A clean report
 * over 2,000 of 5,000 files is the single most dangerous output this product can
 * produce, because it is indistinguishable from a clean estate.
 */
describe("bounded walk", () => {
  it("says nothing was truncated when the whole tree fits", () => {
    const dir = makeTree({ "a.tf": "", "sub/b.tf": "" });
    const walk = walkFilesBySuffixDetailed(dir, ".tf");
    expect(walk.files).toHaveLength(2);
    expect(walk.truncated).toBeNull();
  });

  it("reports the file cap when it stops the walk", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 12; i++) files[`f${i}.tf`] = "";
    const walk = walkFilesBySuffixDetailed(makeTree(files), ".tf", 8, 5);
    expect(walk.files).toHaveLength(5);
    expect(walk.truncated).toEqual({ reason: "file-cap", cap: 5, maxDepth: 8 });
  });

  it("reports the depth limit when it stops the walk", () => {
    const walk = walkFilesBySuffixDetailed(
      makeTree({ "a.tf": "", "one/two/three/deep.tf": "" }),
      ".tf",
      1,
      2000,
    );
    expect(walk.files).toEqual(["a.tf"]);
    expect(walk.truncated?.reason).toBe("max-depth");
  });

  it("does not claim depth truncation for a tree shallower than the limit", () => {
    // the distinction that keeps the flag meaningful: being deep is not being cut
    // off. A false gap would teach people to ignore a true one.
    const walk = walkFilesBySuffixDetailed(makeTree({ "one/two/a.tf": "" }), ".tf", 8, 2000);
    expect(walk.truncated).toBeNull();
  });

  it("does not claim depth truncation when the refused directory holds nothing relevant", () => {
    // a chain of irrelevant directories past the limit is a fully-seen tree,
    // not a gap: the walk probes the directory it refuses, and only a
    // matching file or a non-skipped subdirectory there marks lost coverage.
    // (node_modules would have been skipped at ANY depth, so it counts for
    // nothing here either.)
    const walk = walkFilesBySuffixDetailed(
      makeTree({ "a.tf": "", "one/two/vendored.js": "", "one/two/node_modules/pkg/x.tf": "" }),
      ".tf",
      1,
      2000,
    );
    expect(walk.files).toEqual(["a.tf"]);
    expect(walk.truncated).toBeNull();
  });

  it("claims depth truncation when the refused directory hides a deeper subtree", () => {
    // a subdirectory past the probe is unknowable without a real descent, so
    // the conservative answer stands there.
    const walk = walkFilesBySuffixDetailed(
      makeTree({ "one/two/three/notes.txt": "" }),
      ".tf",
      1,
      2000,
    );
    expect(walk.files).toEqual([]);
    expect(walk.truncated?.reason).toBe("max-depth");
  });

  it("prefers the file cap when both limits were hit", () => {
    const files: Record<string, string> = { "deep/deeper/deepest/x.tf": "" };
    for (let i = 0; i < 6; i++) files[`f${i}.tf`] = "";
    const walk = walkFilesBySuffixDetailed(makeTree(files), ".tf", 1, 3);
    expect(walk.truncated?.reason).toBe("file-cap");
  });
});

describe("readTfTree", () => {
  it("carries the truncation flag with the files it read", () => {
    // the flag travels ON the tree so a consumer cannot take the files without
    // also being handed the fact that they are a subset.
    const dir = makeTree({ "a.tf": 'resource "aws_s3_bucket" "a" {}' });
    const tree = readTfTree(dir);
    expect(tree.files).toHaveLength(1);
    expect(tree.files[0]?.path).toBe("a.tf");
    expect(tree.truncated).toBeNull();
  });
});

describe("describeTruncation", () => {
  it("names the limit and says the findings are a subset", () => {
    const cap = describeTruncation({ reason: "file-cap", cap: 2000, maxDepth: 8 });
    expect(cap).toContain("2000-file limit");
    expect(cap).toContain("only what was walked");

    const depth = describeTruncation({ reason: "max-depth", cap: 2000, maxDepth: 8 });
    expect(depth).toContain("8-directory depth limit");
  });
});

/**
 * The walk bounds a tree by COUNT; these bound it by SIZE. A file count the walk
 * is happy with can still be a heap the run cannot hold, and the failure mode is
 * the one this file exists to prevent — a partial estate described as a whole
 * one, or an OOM part-way through describing it.
 */
describe("byte-bounded read", () => {
  it("reports a file too large to hold instead of dropping it silently", () => {
    const dir = makeTree({
      "small.tf": 'resource "aws_s3_bucket" "a" {}\n',
      "huge.tf": "#".repeat(200),
    });
    const tree = readTfTree(dir, { perFile: 100 });
    expect(tree.files.map((f) => f.path)).toEqual(["small.tf"]);
    // The rest of the estate WAS read whole, so this is not truncation...
    expect(tree.truncated).toBeNull();
    // ...but the file that went unread is named, because a hole nobody is told
    // about reads as a pass.
    expect(tree.oversize).toEqual(["huge.tf"]);
  });

  it("does not refuse a large file the estate could hold", () => {
    // The per-file limit defaults to the whole-tree budget. A six-megabyte
    // generated .tf is unusual, not unreadable, and declining to analyse it
    // would lose findings for no safety gain.
    const dir = makeTree({ "big.tf": "#".repeat(5000) });
    const tree = readTfTree(dir, { total: 1_000_000 });
    expect(tree.files.map((f) => f.path)).toEqual(["big.tf"]);
    expect(tree.oversize).toEqual([]);
  });

  it("reports byte-budget truncation when the aggregate limit stops the read", () => {
    const dir = makeTree({
      "a.tf": "#".repeat(60),
      "b.tf": "#".repeat(60),
      "c.tf": "#".repeat(60),
    });
    const tree = readTfTree(dir, { total: 100 });
    // the read stops on the file that crosses the budget, not before it.
    expect(tree.files).toHaveLength(2);
    expect(tree.truncated).toEqual({ reason: "byte-budget", budget: 100 });
  });

  it("never returns an empty tree that reads as a clean one", () => {
    // A budget too small for anything is degenerate, but the property it exposes
    // is the one that matters everywhere: when nothing could be read, the result
    // must not be an empty file list and no explanation — that is indistinguishable
    // from an estate with no Terraform in it, which is the failure this module
    // exists to prevent.
    const dir = makeTree({ "a.tf": "#".repeat(60), "b.tf": "#".repeat(60) });
    const tree = readTfTree(dir, { total: 1 });
    expect(tree.files).toEqual([]);
    expect(tree.oversize).toEqual(["a.tf", "b.tf"]);
  });

  it("stops on the aggregate budget when the files themselves are readable", () => {
    // perFile given explicitly, so this exercises the AGGREGATE stop rather than
    // the per-file refusal: each file fits, the estate does not.
    const dir = makeTree({
      "a.tf": "#".repeat(60),
      "b.tf": "#".repeat(60),
      "c.tf": "#".repeat(60),
    });
    const tree = readTfTree(dir, { total: 100, perFile: 1000 });
    expect(tree.files).toHaveLength(2);
    expect(tree.oversize).toEqual([]);
    expect(tree.truncated).toEqual({ reason: "byte-budget", budget: 100 });
  });

  it("holds the whole tree when it fits inside both limits", () => {
    const dir = makeTree({ "a.tf": "x", "sub/b.tf": "y" });
    const tree = readTfTree(dir);
    expect(tree.files).toHaveLength(2);
    expect(tree.truncated).toBeNull();
  });

  it("describes a byte-budget stop as a coverage gap in the report's own voice", () => {
    const text = describeTruncation({ reason: "byte-budget", budget: MAX_TF_TOTAL_BYTES });
    expect(text).toContain("50 MiB");
    expect(text).toContain("never read");
  });
});

describe("describeOversize", () => {
  it("names the files and refuses to let their absence read as a pass", () => {
    const text = describeOversize(["generated/huge.tf"]);
    expect(text).toContain("generated/huge.tf");
    expect(text).toContain("NOT scanned");
    expect(text).toContain("not a pass");
  });

  it("summarises rather than listing every path when there are many", () => {
    const many = Array.from({ length: 9 }, (_, i) => `f${i}.tf`);
    const text = describeOversize(many);
    expect(text).toContain("9 file(s)");
    expect(text).toContain("and 4 more");
    // the count is the fact; the full manifest would bury it.
    expect(text).not.toContain("f8.tf");
  });
});
