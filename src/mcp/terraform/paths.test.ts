/**
 * `terraform/paths.ts` — repo-relative path normalization and multi-root
 * discovery. Migrated verbatim from the `mcp/terraform.test.ts` monolith (E12).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRoots, toRepoRelative } from "#app/mcp/terraform/paths";
import { parseCheckovOutput, parseTrivyOutput } from "#app/mcp/terraform/scanners";

describe("path normalization (Bug 1 — portable, repo-relative paths)", () => {
  const trivyTarget = (target: string): string =>
    JSON.stringify({
      Results: [
        {
          Target: target,
          Misconfigurations: [
            { AVDID: "r", Severity: "high", Status: "FAIL", CauseMetadata: { StartLine: 5 } },
          ],
        },
      ],
    });
  const trivyFile = (target: string, cwd: string): string =>
    parseTrivyOutput(trivyTarget(target), cwd)[0]!.location.file;

  it("rewrites an absolute scanner path to repo-relative posix", () => {
    expect(trivyFile("/repo/sub/main.tf", "/repo/sub")).toBe("main.tf");
    expect(trivyFile("D:\\repo\\sub\\net\\vpc.tf", "D:\\repo\\sub")).toBe("net/vpc.tf");
  });

  it("strips checkov's leading-slash path", () => {
    const file = parseCheckovOutput(
      JSON.stringify({
        results: {
          failed_checks: [{ check_id: "CKV_X", file_path: "/main.tf", file_line_range: [5] }],
        },
      }),
      "/repo",
    )[0]!.location.file;
    expect(file).toBe("main.tf");
  });

  it("yields the SAME concern id regardless of the machine's absolute prefix", () => {
    // the core Bug 1 regression: a Linux CI runner and a Windows dev box reported
    // the same logical file under different absolute paths and got different ids.
    const ci = parseTrivyOutput(
      trivyTarget("/home/runner/work/repo/main.tf"),
      "/home/runner/work/repo",
    )[0]!;
    const dev = parseTrivyOutput(
      trivyTarget("D:\\Users\\dev\\repo\\main.tf"),
      "D:\\Users\\dev\\repo",
    )[0]!;
    expect(ci.location.file).toBe("main.tf");
    expect(dev.location.file).toBe("main.tf");
    expect(ci.id).toBe(dev.id);
  });
});

describe("resolveRoots (multi-root discovery → operate list)", () => {
  it("returns one root per provider/backend dir, with relDir + absDir", () => {
    const root = mkdtempSync(join(tmpdir(), "tf-resolve-"));
    mkdirSync(join(root, "terraform"), { recursive: true });
    mkdirSync(join(root, "terraform", "core"), { recursive: true });
    writeFileSync(join(root, "terraform", "providers.tf"), 'provider "aws" {}');
    writeFileSync(join(root, "terraform", "core", "providers.tf"), 'provider "aws" {}');
    const roots = resolveRoots(root);
    expect(roots.map((r) => r.relDir)).toEqual(["terraform", "terraform/core"]);
    expect(roots[0]!.absDir).toBe(join(root, "terraform"));
    rmSync(root, { recursive: true, force: true });
  });

  it("falls back to cwd itself as a single root when none is detected", () => {
    const root = mkdtempSync(join(tmpdir(), "tf-resolve-none-"));
    writeFileSync(join(root, "main.tf"), 'resource "aws_s3_bucket" "b" {}');
    expect(resolveRoots(root)).toEqual([{ absDir: root, relDir: "" }]);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("toRepoRelative", () => {
  it("returns '(unknown)' for an empty path and strips ./ prefixes", () => {
    expect(toRepoRelative(undefined, "/repo")).toBe("(unknown)");
    expect(toRepoRelative("", "/repo")).toBe("(unknown)");
    expect(toRepoRelative("./main.tf", "")).toBe("main.tf");
    expect(toRepoRelative("/repo/", "/repo")).toBe("(unknown)");
  });
});
