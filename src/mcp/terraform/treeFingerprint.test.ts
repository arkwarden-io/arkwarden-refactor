import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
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

  it("is unfingerprintable, and never equal to itself, when the file cap cut the walk short", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 2001; i++) files[`m${i}.tf`] = `# ${i}\n`;
    const dir = tree(files);
    const a = proofTreeFingerprint(dir);
    expect(isUnfingerprintable(a)).toBe(true);
    // a stale proof recorded from a partial tree must not look fresh against another partial read
    expect(proofTreeFingerprint(dir)).not.toBe(a);
    expect(isUnfingerprintable(planTreeFingerprint(dir))).toBe(true);
  });

  it("is unfingerprintable when the depth limit hid a Terraform file", () => {
    const deep = `${"d/".repeat(12)}main.tf`;
    const dir = tree({ "main.tf": "a\n", [deep]: "hidden\n" });
    expect(isUnfingerprintable(proofTreeFingerprint(dir))).toBe(true);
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
