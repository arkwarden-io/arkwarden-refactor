// Runs the REAL gitleaks binary, to hold what the mocked tests in guardrails.test.ts cannot: that
// nothing a pull request can commit silences its own finding. Skipped when no binary is
// available: set ARKWARDEN_TEST_GITLEAKS to its path, or have `gitleaks` on PATH.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { assertNoSecretsInDiff } from "#app/mcp/guardrails/secretScan";
import type { ToolContext } from "#app/mcp/server";

function findGitleaks(): string | undefined {
  const candidates = [
    process.env.ARKWARDEN_TEST_GITLEAKS,
    join(homedir(), ".cache", "ih-clones", "gitleaks-bin", "gitleaks"),
  ];
  const onPath = (process.env.PATH ?? "")
    .split(":")
    .filter(Boolean)
    .map((d) => join(d, "gitleaks"));
  return [...candidates, ...onPath].find((p): p is string => !!p && existsSync(p));
}

const binary = findGitleaks();

// an npm token shape the built-in detectors do not know, so any finding here is gitleaks's
const LEAK_LINE = 'registry_value = "npm_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"';
const RULE = /gitleaks:npm-access-token/;

describe.skipIf(!binary)("gitleaks with a repository that tries to silence its own finding", () => {
  let scratch: string;
  let binDir: string;
  let repo: string;
  let base: string;
  let leakSha: string;
  const savedCwd = process.cwd();
  const savedPath = process.env.PATH;

  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: repo, encoding: "utf8" },
    ).trim();

  /** a repo whose second commit adds the leak, plus whatever else `files` puts in that commit */
  function arrange(files: Record<string, string> = {}, leak = LEAK_LINE): void {
    repo = join(scratch, `repo-${Math.random().toString(36).slice(2)}`);
    mkdirSync(repo);
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "base\n");
    git("add", ".");
    git("commit", "-qm", "base");
    base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "x.tf"), `${leak}\n`);
    for (const [name, body] of Object.entries(files)) writeFileSync(join(repo, name), body);
    git("add", ".");
    git("commit", "-qm", "leak");
    leakSha = git("rev-parse", "HEAD");
    process.chdir(repo);
  }

  const scan = () =>
    assertNoSecretsInDiff({
      toolState: {
        selectedMode: "Remediate",
        initialHead: { kind: "branch", name: "main" },
        initialSha: base,
      },
      payload: { gitleaks: true },
      tmpdir: scratch,
    } as unknown as ToolContext);

  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "iw-gitleaks-real-"));
    binDir = join(scratch, "bin");
    mkdirSync(binDir);
    symlinkSync(binary as string, join(binDir, "gitleaks"));
    process.env.PATH = `${binDir}:${savedPath}`;
  });
  afterEach(() => process.chdir(savedCwd));
  afterAll(() => {
    process.env.PATH = savedPath;
    rmSync(scratch, { recursive: true, force: true });
  });

  it("finds the secret when nothing silences it (the control)", () => {
    arrange();
    expect(scan).toThrow(RULE);
  });

  it("is not silenced by a .gitleaksignore listing the finding's fingerprint", () => {
    arrange();
    writeFileSync(join(repo, ".gitleaksignore"), `${leakSha}:x.tf:npm-access-token:1\n`);
    expect(scan).toThrow(RULE);
  });

  it("is not silenced by an inline gitleaks:allow comment", () => {
    arrange({}, `${LEAK_LINE} # gitleaks:allow`);
    expect(scan).toThrow(RULE);
  });

  it("is not silenced by the repository's own .gitleaks.toml allowlist", () => {
    arrange({ ".gitleaks.toml": '[allowlist]\nregexes = [".*"]\n' });
    expect(scan).toThrow(RULE);
  });

  it("passes a change with no secret", () => {
    arrange({}, 'registry_value = "none"');
    expect(scan).not.toThrow();
  });
});
