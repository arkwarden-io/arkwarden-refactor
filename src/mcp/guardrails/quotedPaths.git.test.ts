// SPDX-License-Identifier: AGPL-3.0-only

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { changedFilesSinceRunStart, enforceCiPathBaseline } from "#app/mcp/guardrails/paths";
import type { ToolContext } from "#app/mcp/server";

// git quotes these names unless asked for `-z`, `core.quotePath` or not
const NAMES = [
  '.claude/agents/q"uote.md',
  ".claude/agents/back\\slash.md",
  ".cursor/rules/ta\tb.mdc",
  '.github/workflows/q"uote.yml',
  'a"b/CLAUDE.md',
];

describe("a changed path git would quote", () => {
  const cwd = process.cwd();
  let dir: string;
  let ctx: ToolContext;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "akw-quoted-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd: dir,
        encoding: "utf-8",
      }).trim();
    git("init", "-q");
    git("commit", "-qm", "base", "--allow-empty");
    const base = git("rev-parse", "HEAD");
    for (const name of NAMES) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), "marker\n");
    }
    git("add", "-A");
    git("commit", "-qm", "head");
    process.chdir(dir);
    ctx = {
      payload: {},
      toolState: { selectedMode: "Task", initialHead: { kind: "detached", sha: base } },
    } as unknown as ToolContext;
  });
  afterAll(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });

  it("is listed as it is stored", () => {
    expect(changedFilesSinceRunStart(ctx).sort()).toEqual([...NAMES].sort());
  });

  it("is refused by the CI-path guardrail", () => {
    for (const name of NAMES) {
      expect(() => enforceCiPathBaseline(ctx)).toThrow(`  - ${name}`);
    }
  });
});
