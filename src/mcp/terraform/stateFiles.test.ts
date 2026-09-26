import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { COMMITTED_STATE_FILE, NATIVE_SOURCE } from "#app/mcp/terraform/nativeRules";
import {
  findCommittedStateFiles,
  MAX_STATE_FILE_FINDINGS,
  scanCommittedStateFiles,
} from "#app/mcp/terraform/stateFiles";

// Real git repositories, not a mocked `run`. The whole rule is one git
// invocation, so a test that stubs it would assert only that we can write a
// fixture — every property worth pinning (tracked vs untracked, the pathspecs,
// NUL separation, the not-a-repo gap) lives in git's behaviour.
const dirs: string[] = [];

function repo(files: Record<string, string>, opts: { track?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "iw-state-"));
  dirs.push(dir);
  const git = (...args: string[]): void => {
    execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  };
  git("init", "-q");
  git("config", "user.email", "t@example.invalid");
  git("config", "user.name", "t");
  for (const [path, body] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
  // -f: a repo that .gitignores state is the CORRECT setup, and the point of
  // these fixtures is the incorrect one.
  if (opts.track !== false) git("add", "-A", "-f");
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("findCommittedStateFiles", () => {
  it("finds a tracked terraform.tfstate", () => {
    const scan = findCommittedStateFiles(repo({ "terraform.tfstate": "{}", "main.tf": "" }));
    expect(scan).toEqual({ ok: true, paths: ["terraform.tfstate"], capped: 0 });
  });

  it("finds a tracked .tfstate.backup", () => {
    const scan = findCommittedStateFiles(repo({ "terraform.tfstate.backup": "{}" }));
    expect(scan.ok && scan.paths).toEqual(["terraform.tfstate.backup"]);
  });

  it("finds the timestamped backup a `terraform state` subcommand writes", () => {
    const scan = findCommittedStateFiles(repo({ "terraform.tfstate.1700000000.backup": "{}" }));
    expect(scan.ok && scan.paths).toEqual(["terraform.tfstate.1700000000.backup"]);
  });

  it("finds workspace state under terraform.tfstate.d", () => {
    const scan = findCommittedStateFiles(
      repo({ "terraform.tfstate.d/prod/terraform.tfstate": "{}" }),
    );
    expect(scan.ok && scan.paths).toEqual(["terraform.tfstate.d/prod/terraform.tfstate"]);
  });

  it("finds state nested at any depth", () => {
    const scan = findCommittedStateFiles(repo({ "env/prod/eu/terraform.tfstate": "{}" }));
    expect(scan.ok && scan.paths).toEqual(["env/prod/eu/terraform.tfstate"]);
  });

  // the property that keeps the CLI from crying wolf on a developer's machine
  it("ignores an UNTRACKED state file left by a local apply", () => {
    const scan = findCommittedStateFiles(repo({ "terraform.tfstate": "{}" }, { track: false }));
    expect(scan).toEqual({ ok: true, paths: [], capped: 0 });
  });

  it("ignores files that merely look like state", () => {
    const scan = findCommittedStateFiles(
      repo({
        "main.tf": "",
        "plan.tfplan": "",
        "notes-about-tfstate.md": "",
        "tfstate.tf": "",
      }),
    );
    expect(scan.ok && scan.paths).toEqual([]);
  });

  it("reports a clean repo as clean, not as unavailable", () => {
    expect(findCommittedStateFiles(repo({ "main.tf": "" }))).toEqual({
      ok: true,
      paths: [],
      capped: 0,
    });
  });

  // FAILS SAFE. A directory that is not a repository and a repository git
  // refuses to read (dubious ownership in a container job, a corrupt index)
  // both fail `ls-files` AND `rev-parse` with a non-zero status, and nothing but
  // localised prose separates them. Reporting the gap on both is the only
  // reading that never claims a check ran when it did not.
  it("reports a coverage gap outside a git work tree rather than guessing clean", () => {
    const dir = mkdtempSync(join(tmpdir(), "iw-nogit-"));
    dirs.push(dir);
    writeFileSync(join(dir, "terraform.tfstate"), "{}");
    const scan = findCommittedStateFiles(dir);
    expect(scan.ok).toBe(false);
    expect(!scan.ok && scan.reason).toMatch(/could not list tracked files/);
  });

  it("sorts paths so a finding set is stable between runs", () => {
    const scan = findCommittedStateFiles(
      repo({ "b/terraform.tfstate": "{}", "a/terraform.tfstate": "{}" }),
    );
    expect(scan.ok && scan.paths).toEqual(["a/terraform.tfstate", "b/terraform.tfstate"]);
  });
});

describe("scanCommittedStateFiles", () => {
  it("raises one high-severity security concern per committed state file", () => {
    const { concerns, gaps } = scanCommittedStateFiles(
      repo({ "terraform.tfstate": "{}", "env/prod/terraform.tfstate": "{}" }),
    );
    expect(concerns).toHaveLength(2);
    expect(gaps).toBeUndefined();
    const [first] = concerns;
    expect(first).toMatchObject({
      source: NATIVE_SOURCE,
      rule_id: `${NATIVE_SOURCE}:${COMMITTED_STATE_FILE}`,
      severity: "high",
      category: "security",
    });
    // anchored to the file, never to a line inside it
    expect(first?.location).toEqual({ file: "env/prod/terraform.tfstate", line: null });
  });

  it("never quotes the file's contents in the evidence", () => {
    const secret = "AKIAIOSFODNN7EXAMPLE";
    const { concerns } = scanCommittedStateFiles(
      repo({ "terraform.tfstate": JSON.stringify({ secret }) }),
    );
    expect(concerns[0]?.evidence).not.toContain(secret);
    expect(concerns[0]?.evidence).toContain("terraform.tfstate");
  });

  it("tells the reader to rotate, not just to delete", () => {
    const { concerns } = scanCommittedStateFiles(repo({ "terraform.tfstate": "{}" }));
    expect(concerns[0]?.evidence).toMatch(/rotate/i);
    expect(concerns[0]?.remediation_hint).toMatch(/rotate/i);
  });

  it("raises a gap, not a clean result, outside a git work tree", () => {
    const dir = mkdtempSync(join(tmpdir(), "iw-nogit-"));
    dirs.push(dir);
    writeFileSync(join(dir, "terraform.tfstate"), "{}");
    const { concerns, gaps } = scanCommittedStateFiles(dir);
    expect(concerns).toEqual([]);
    expect(gaps?.[0]?.reason).toMatch(/was not established/);
  });

  it("reports a coverage gap — and no concerns — when git itself is unavailable", () => {
    // PATH without git: the one case where we cannot even tell which situation
    // we are in, which is precisely what a coverage gap is for.
    const dir = repo({ "terraform.tfstate": "{}" });
    const path = process.env.PATH;
    process.env.PATH = mkdtempSync(join(tmpdir(), "iw-empty-path-"));
    try {
      const { concerns, gaps } = scanCommittedStateFiles(dir);
      expect(concerns).toEqual([]);
      expect(gaps?.[0]?.check).toBe(`${NATIVE_SOURCE}:${COMMITTED_STATE_FILE}`);
      expect(gaps?.[0]?.reason).toMatch(/was not established/);
    } finally {
      process.env.PATH = path;
    }
  });

  it("caps the finding set and says how many it did not list", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < MAX_STATE_FILE_FINDINGS + 3; i++) files[`d${i}/terraform.tfstate`] = "{}";
    const { concerns, gaps } = scanCommittedStateFiles(repo(files));
    expect(concerns).toHaveLength(MAX_STATE_FILE_FINDINGS);
    // stated on the findings, NOT as a coverage gap: the rule ran over every
    // file, and a gap would count it as inconclusive in the verification summary.
    expect(gaps).toBeUndefined();
    expect(concerns[0]?.evidence).toContain("3 further committed state file(s)");
  });

  it("gives each file its own content id, so a fix clears exactly one finding", () => {
    const { concerns } = scanCommittedStateFiles(
      repo({ "a/terraform.tfstate": "{}", "b/terraform.tfstate": "{}" }),
    );
    expect(new Set(concerns.map((c) => c.id)).size).toBe(2);
  });
});
