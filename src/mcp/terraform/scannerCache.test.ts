import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearScannerCache, treeHash } from "#app/mcp/terraform/scannerCache";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "scancache-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  clearScannerCache();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("treeHash — the cache's self-invalidation property", () => {
  it("is stable for an unchanged tree + toolchain", () => {
    const d = tmp();
    writeFileSync(join(d, "main.tf"), 'resource "aws_s3_bucket" "b" {}\n');
    expect(treeHash(d, "sig")).toBe(treeHash(d, "sig"));
  });

  it("CHANGES when a file's content changes (so a fix always busts the cache)", () => {
    const d = tmp();
    const f = join(d, "main.tf");
    writeFileSync(f, 'resource "aws_s3_bucket" "b" {}\n');
    const before = treeHash(d, "sig");
    writeFileSync(f, 'resource "aws_s3_bucket" "b" { acl = "private" }\n');
    expect(treeHash(d, "sig")).not.toBe(before);
  });

  it("changes when a new Terraform file appears", () => {
    const d = tmp();
    writeFileSync(join(d, "main.tf"), "x = 1\n");
    const before = treeHash(d, "sig");
    writeFileSync(join(d, "extra.tf"), "y = 2\n");
    expect(treeHash(d, "sig")).not.toBe(before);
  });

  it("changes when the toolchain signature changes (different selected tools)", () => {
    const d = tmp();
    writeFileSync(join(d, "main.tf"), "x = 1\n");
    expect(treeHash(d, "sigA")).not.toBe(treeHash(d, "sigB"));
  });
});
