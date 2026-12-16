// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { legacyBaselineWarning, readLegacyBaseline } from "#app/mcp/terraform/legacyBaseline";
import { buildConcern, type Concern, concernKeyOf } from "#app/scan/index";

const FILE = ".arkwarden.baseline.json";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "legacy-baseline-"));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) writeFileSync(join(dir, rel), content);
  return dir;
}

/** A git checkout whose `origin/main` holds `baseFiles` and whose working tree holds `headFiles`. */
function prRepo(baseFiles: Record<string, string>, headFiles: Record<string, string>): string {
  const dir = repo(baseFiles);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: dir,
      stdio: "pipe",
    });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const [rel, content] of Object.entries(headFiles)) writeFileSync(join(dir, rel), content);
  return dir;
}

function finding(rule: string, file: string, line: number): Concern {
  return buildConcern({
    source: "trivy",
    rule,
    file,
    line,
    severity: "high",
    category: "security",
    evidence: `${rule} at ${file}:${line}`,
    remediation_hint: null,
  });
}

const v1 = (...concerns: Concern[]) =>
  JSON.stringify({ version: 1, created: "2026-01-01", keys: concerns.map(concernKeyOf) });
const v2 = (keys: string[]) => JSON.stringify({ version: 2, created: "2026-12-01", keys });

const NOT_A_PR = { kind: "not-a-pr" } as const;

describe("readLegacyBaseline and legacyBaselineWarning", () => {
  it("warns by name when the report has no baseline to compare with because the file is version 1", () => {
    const cwd = repo({ [FILE]: v1(finding("AVD-AWS-0088", "main.tf", 3)) });
    const warning = legacyBaselineWarning(cwd, NOT_A_PR);
    expect(warning).toContain(FILE);
    expect(warning).toMatch(/version 1/);
    expect(warning).toContain("arkwarden-refactor assess --write-baseline");
  });

  it("warns on a pull request about the base's file, not the head's", () => {
    const accepted = finding("AVD-AWS-0088", "main.tf", 3);
    const baseHasV1 = prRepo({ [FILE]: v1(accepted) }, { [FILE]: v2(["k"]) });
    expect(legacyBaselineWarning(baseHasV1, { kind: "base", ref: "main" })).toContain(FILE);
    const headOnlyV1 = prRepo({ "README.md": "x" }, { [FILE]: v1(accepted) });
    expect(legacyBaselineWarning(headOnlyV1, { kind: "base", ref: "main" })).toBeUndefined();
  });

  it("has nothing to say about a version 2 file", () => {
    const cwd = repo({ [FILE]: v2(["k"]) });
    expect(readLegacyBaseline(cwd, NOT_A_PR)).toEqual({ kind: "none" });
    expect(legacyBaselineWarning(cwd, NOT_A_PR)).toBeUndefined();
  });
});
