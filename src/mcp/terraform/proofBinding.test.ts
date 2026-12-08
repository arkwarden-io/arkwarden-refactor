import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildRefactorStatement } from "#app/mcp/terraform/evidence";
import { proofDescribesTree, refactorProofForTree } from "#app/mcp/terraform/proofBinding";
import type { ScanSession } from "#app/mcp/terraform/scanSession";
import {
  FINGERPRINT_WALK_MAX_DEPTH,
  proofTreeFingerprint,
} from "#app/mcp/terraform/treeFingerprint";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "akw-proof-binding-"));
  dirs.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, body);
  }
  return dir;
}

const proven = {
  equivalent: true,
  verdict: "proven" as const,
  resource_set_equivalent: true,
  arg_names_equivalent: true,
  moves_exhaustive: true,
  moves_detected: 2,
  validate_passed: true,
  fmt_clean: true,
  uncovered_moves: [],
  reasons: [],
};

const sessionWith = (dir: string, over: Partial<typeof proven> = {}): ScanSession => ({
  refactorEquivalence: { ...proven, ...over, tree_fingerprint: proofTreeFingerprint(dir) },
});

describe("a refactor proof is bound to the tree it compared", () => {
  it("is honoured while the tree is unchanged", () => {
    const dir = tree({ "main.tf": 'resource "aws_s3_bucket" "a" {}\n' });
    const session = sessionWith(dir);
    expect(refactorProofForTree(session, dir)).toBe(session.refactorEquivalence);
  });

  it("is downgraded to unverifiable when a Terraform file changes after the proof", () => {
    const dir = tree({ "main.tf": 'resource "aws_s3_bucket" "a" {}\n' });
    const session = sessionWith(dir);
    writeFileSync(join(dir, "main.tf"), 'resource "aws_s3_bucket" "b" {}\n');
    const out = refactorProofForTree(session, dir);
    expect(out?.equivalent).toBe(false);
    expect(out?.verdict).toBe("unverifiable");
    expect(out?.reasons[0]).toMatch(/changed after terraform_equivalence_check proved it/);
    // the recorded proof itself is untouched
    expect(session.refactorEquivalence?.equivalent).toBe(true);
  });

  it("is downgraded when a file is added, or a .tofu or .tfvars file changes", () => {
    const dir = tree({ "main.tf": 'resource "aws_s3_bucket" "a" {}\n', "x.tfvars": "a = 1\n" });
    const session = sessionWith(dir);
    expect(proofDescribesTree(session.refactorEquivalence!, dir)).toBe(true);
    writeFileSync(join(dir, "x.tfvars"), "a = 2\n");
    expect(proofDescribesTree(session.refactorEquivalence!, dir)).toBe(false);
    const fresh = sessionWith(dir);
    writeFileSync(join(dir, "extra.tofu"), "# new\n");
    expect(proofDescribesTree(fresh.refactorEquivalence!, dir)).toBe(false);
  });

  it("is downgraded when a provider lock file changes", () => {
    const dir = tree({
      "main.tf": 'resource "aws_s3_bucket" "a" {}\n',
      ".terraform.lock.hcl":
        'provider "registry.terraform.io/hashicorp/aws" { version = "5.1.0" }\n',
    });
    const session = sessionWith(dir);
    writeFileSync(
      join(dir, ".terraform.lock.hcl"),
      'provider "registry.terraform.io/hashicorp/aws" { version = "6.0.0" }\n',
    );
    expect(refactorProofForTree(session, dir)?.verdict).toBe("unverifiable");
  });

  it("fails closed for a proof recorded with no fingerprint", () => {
    const dir = tree({ "main.tf": "# x\n" });
    const session: ScanSession = { refactorEquivalence: { ...proven } };
    expect(refactorProofForTree(session, dir)?.equivalent).toBe(false);
  });

  it("cannot be discharged by the plan escape once stale", () => {
    const dir = tree({ "main.tf": "# x\n" });
    const session = sessionWith(dir, { equivalent: false, verdict: "unverifiable" as never });
    (
      session.refactorEquivalence as { unsettled_only_keyed_relevel?: boolean }
    ).unsettled_only_keyed_relevel = true;
    writeFileSync(join(dir, "main.tf"), "# y\n");
    expect(refactorProofForTree(session, dir)?.unsettled_only_keyed_relevel).toBe(false);
  });

  it("reaches the signed evidence as unverifiable, never as proven, once stale", () => {
    const dir = tree({ "main.tf": "# x\n" });
    const session = sessionWith(dir);
    const statement = (equivalence: ScanSession["refactorEquivalence"]) =>
      buildRefactorStatement({ equivalence, provenance: [], proposedUnproven: false });
    expect(statement(refactorProofForTree(session, dir))?.verdict).toBe("equivalence-proven");
    writeFileSync(join(dir, "main.tf"), "# y\n");
    expect(statement(refactorProofForTree(session, dir))?.verdict).toBe("equivalence-unverifiable");
  });

  it("returns nothing when no proof was recorded", () => {
    expect(refactorProofForTree({}, tmpdir())).toBeUndefined();
  });
});

describe("a refactor proof of a tree that could not be read in full", () => {
  it("is stale: neither a recorded nor a current partial-tree fingerprint can look fresh", () => {
    // outside a git checkout, where only the bounded fallback walk can list the tree
    const dir = tree({
      "main.tf": "# a\n",
      [`${"d/".repeat(FINGERPRINT_WALK_MAX_DEPTH + 4)}main.tf`]: "# b\n",
    });
    const session = sessionWith(dir);
    expect(session.refactorEquivalence?.tree_fingerprint).toMatch(/^unfingerprintable:/);
    expect(proofDescribesTree(session.refactorEquivalence as never, dir)).toBe(false);
    expect(refactorProofForTree(session, dir)?.verdict).toBe("unverifiable");
  });
});
