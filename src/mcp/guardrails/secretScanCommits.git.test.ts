// SPDX-License-Identifier: AGPL-3.0-only

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REMEDIATE_MODE } from "#app/mcp/guardrails";
import { assertNoSecretsInDiff } from "#app/mcp/guardrails/secretScan";
import type { ToolContext } from "#app/mcp/server";

const cwd = process.cwd();
let dir: string;
afterEach(() => {
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
});

// a harmless made-up value, put together here so that no scanner reads one in this file
const DUMMY = ["Dummy", "Marker", "Value", "0001"].join("-");

/** the run's context over a repository holding `first` and then `second`, committed on a base */
function twoCommits(first: string, second: string): ToolContext {
  dir = mkdtempSync(join(tmpdir(), "akw-commits-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: dir,
      encoding: "utf-8",
    }).trim();
  git("init", "-q");
  git("commit", "-qm", "base", "--allow-empty");
  const base = git("rev-parse", "HEAD");
  for (const text of [first, second]) {
    writeFileSync(join(dir, "main.tf"), text);
    git("add", "-A");
    git("commit", "-qm", "c");
  }
  process.chdir(dir);
  return {
    payload: {},
    tmpdir: dir,
    toolState: { selectedMode: REMEDIATE_MODE, initialHead: { kind: "detached", sha: base } },
  } as unknown as ToolContext;
}

const assignment = (value: string) =>
  `resource "aws_db_instance" "a" {\n  password = ${value}\n}\n`;
const variable = (body: string) => `variable "db_password" {\n  type = string\n${body}}\n`;

describe("a literal removed by a later commit is still pushed, so still refused", () => {
  it.each([
    ["an assignment", assignment(`"${DUMMY}"`), assignment("var.db_password")],
    ["a variable default", variable(`  default = "${DUMMY}"\n`), variable("")],
  ])("%s", (_name, first, second) => {
    expect(() => assertNoSecretsInDiff(twoCommits(first, second))).toThrow(
      /secret-scan guardrail[\s\S]*Rewrite the commit[\s\S]*main\.tf/,
    );
  });

  it("passes commits that never held one", () => {
    const ctx = twoCommits(variable(""), assignment("var.db_password"));
    expect(() => assertNoSecretsInDiff(ctx)).not.toThrow();
  });
});
