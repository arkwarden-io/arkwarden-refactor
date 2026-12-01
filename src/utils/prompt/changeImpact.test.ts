import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";

const gitExecMock = vi.hoisted(() => vi.fn());
vi.mock("#app/utils/gitExec", () => ({ gitExec: gitExecMock }));

import {
  type ChangedFile,
  createChangeImpactArtifact,
  describeGrepFailure,
  extractTerraformAtoms,
  type GrepHit,
  parseGrepHits,
  renderChangeImpactArtifact,
} from "#app/utils/prompt/changeImpact";

/** build a minimal PullFile-shaped changed file with a unified-diff patch. */
function file(filename: string, patch: string, previous_filename?: string): ChangedFile {
  return { filename, patch, previous_filename };
}

describe("extractTerraformAtoms", () => {
  it("extracts the canonical reference form for each HCL declaration kind", () => {
    const { atoms } = extractTerraformAtoms([
      file(
        "main.tf",
        [
          "@@ -1,0 +1,5 @@",
          '+variable "instance_type" {',
          '+resource "aws_s3_bucket" "this" {',
          '+data "aws_ami" "ubuntu" {',
          '+module "vpc" {',
          '+output "vpc_id" {',
        ].join("\n"),
      ),
    ]);
    const byLabel = Object.fromEntries(atoms.map((a) => [a.label, a.ref]));
    expect(byLabel["var.instance_type"]).toBe("var.instance_type");
    expect(byLabel["aws_s3_bucket.this"]).toBe("aws_s3_bucket.this");
    expect(byLabel["data.aws_ami.ubuntu"]).toBe("data.aws_ami.ubuntu");
    expect(byLabel["module.vpc"]).toBe("module.vpc");
    // an output is grepped by its `module.<caller>.<name>` access form (regex),
    // not the bare `.<name>` which would match every attribute access named `id`.
    expect(byLabel["output.vpc_id"]).toBe("module\\.[A-Za-z0-9_-]+\\.vpc_id");
    const outputAtom = atoms.find((a) => a.label === "output.vpc_id");
    expect(outputAtom?.regex).toBe(true);
    // the fixed-string refs carry no regex flag
    expect(atoms.find((a) => a.label === "var.instance_type")?.regex).toBeUndefined();
  });

  it("ignores non-Terraform files and non-declaration lines", () => {
    const { atoms } = extractTerraformAtoms([
      file("app.ts", '@@ -1,0 +1,1 @@\n+const resource = "aws_s3_bucket";'),
      file("main.tf", '@@ -1,0 +1,2 @@\n+  bucket = "my-bucket"\n+  tags = {}'),
    ]);
    expect(atoms).toHaveLength(0);
  });

  it("captures removed declarations against the old path and records added-line keys", () => {
    const { atoms, addedLines } = extractTerraformAtoms([
      file(
        "renamed.tf",
        ["@@ -1,1 +1,1 @@", '-variable "old_name" {', '+variable "new_name" {'].join("\n"),
        "old.tf",
      ),
    ]);
    const removed = atoms.find((a) => a.label === "var.old_name");
    const added = atoms.find((a) => a.label === "var.new_name");
    expect(removed?.where).toEqual({ path: "old.tf", line: 1, kind: "removed" });
    expect(added?.where.kind).toBe("added");
    // the added declaration line is tracked so grep hits on it are excluded
    expect(addedLines.has("renamed.tf 1")).toBe(true);
  });
});

describe("parseGrepHits", () => {
  it("parses `path:line:text` porcelain and tolerates colons in the text", () => {
    const hits = parseGrepHits(
      [
        "modules/net/main.tf:12:  type = var.instance_type",
        "outputs.tf:3:  value = var.instance_type  # note: keep",
      ].join("\n"),
    );
    expect(hits).toEqual([
      { path: "modules/net/main.tf", line: 12, text: "  type = var.instance_type" },
      { path: "outputs.tf", line: 3, text: "  value = var.instance_type  # note: keep" },
    ]);
  });

  it("skips malformed lines", () => {
    expect(parseGrepHits("no-line-number-here\nfoo.tf:9:ok")).toEqual([
      { path: "foo.tf", line: 9, text: "ok" },
    ]);
  });
});

describe("renderChangeImpactArtifact", () => {
  const atoms = extractTerraformAtoms([
    file("variables.tf", '@@ -1,0 +1,1 @@\n+variable "instance_type" {'),
  ]).atoms;

  it("renders references and excludes the PR's own added lines", () => {
    const hitsByRef = new Map<string, GrepHit[]>([
      [
        "var.instance_type",
        [
          { path: "variables.tf", line: 1, text: 'variable "instance_type" {' },
          { path: "ec2.tf", line: 8, text: "  instance_type = var.instance_type" },
        ],
      ],
    ]);
    const out = renderChangeImpactArtifact({
      atoms,
      hitsByRef,
      addedLines: new Set(["variables.tf 1"]),
      baseSha: "aaaaaaaaaa",
      headSha: "bbbbbbbbbb",
      fileCount: 1,
    });
    expect(out.atomCount).toBe(1);
    // the ec2.tf reference is shown; the added declaration line is excluded
    // from the reference bullets (the "Changed at" line still names it).
    expect(out.content).toContain("`ec2.tf`:8");
    expect(out.content).not.toContain("- `variables.tf`:1");
    expect(out.content).toContain("var.instance_type");
    expect(out.content).toContain("Supplemental and explicitly incomplete");
  });

  it("emits the honest empty note when nothing references the change", () => {
    const out = renderChangeImpactArtifact({
      atoms,
      hitsByRef: new Map(),
      addedLines: new Set(),
      baseSha: "aaaaaaa",
      headSha: "bbbbbbb",
      fileCount: 1,
    });
    expect(out.atomCount).toBe(0);
    expect(out.content).toContain("not evidence of no wider impact");
  });

  it("surfaces a lookup error in the header", () => {
    const out = renderChangeImpactArtifact({
      atoms,
      hitsByRef: new Map(),
      addedLines: new Set(),
      baseSha: "aaaaaaa",
      headSha: "bbbbbbb",
      fileCount: 1,
      lookupError: "git grep exit 128",
    });
    expect(out.content).toContain("Reference lookup unavailable: git grep exit 128");
  });
});

describe("describeGrepFailure", () => {
  it("keeps just the status when git said nothing", () => {
    expect(describeGrepFailure(128, "")).toBe("git grep exit 128");
  });

  it("adds the head of git's stderr on one line", () => {
    expect(describeGrepFailure(128, "fatal: unable to read 1a2b3c\nremote: promisor gone\n")).toBe(
      "git grep exit 128: fatal: unable to read 1a2b3c remote: promisor gone",
    );
  });

  it("cuts a long stderr and masks credentials in a URL", () => {
    const out = describeGrepFailure(
      128,
      `fatal: could not fetch https://x-access-token:ghs_secret@github.com/o/r.git ${"x".repeat(500)}`,
    );
    expect(out).not.toContain("ghs_secret");
    expect(out).toContain("https://***@github.com");
    expect(out.length).toBeLessThan(260);
  });
});

describe("createChangeImpactArtifact", () => {
  it("names git's stderr in the artifact when the reference lookup fails", () => {
    gitExecMock.mockImplementation(
      (_args: string[], options: { onError?: (r: object) => void }) => {
        options.onError?.({
          status: 128,
          stdout: "",
          stderr: "fatal: bad object in promisor pack",
        });
        return "";
      },
    );
    const result = createChangeImpactArtifact({
      files: [file("main.tf", ["@@ -1,0 +1,1 @@", '+variable "region" {'].join("\n"))],
      tmpdir: tmpdir(),
      pullNumber: 7,
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
    });
    expect(result).not.toBeNull();
    const content = readFileSync(result?.path ?? "", "utf8");
    rmSync(result?.path ?? "", { force: true });
    expect(content).toContain(
      "Reference lookup unavailable: git grep exit 128: fatal: bad object in promisor pack.",
    );
  });
});
