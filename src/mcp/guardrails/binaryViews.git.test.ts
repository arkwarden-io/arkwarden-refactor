// What a push destroys, judged once for each binary's view of the configuration, each against a
// real repository: a `.tofu` file hides its `.tf` twin from OpenTofu and is not read by Terraform.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  assertNoBlockedDestroy,
  assertNoUncoveredRename,
  noteWeakenedLifecycleGuards,
  REMEDIATE_MODE,
} from "#app/mcp/guardrails";
import { assertNoSecretsInDiff } from "#app/mcp/guardrails/secretScan";
import { assertNoLoosenedUpperBound } from "#app/mcp/guardrails/versionCapGate";
import type { ToolContext } from "#app/mcp/server";
import { readTreeAtRef, readWorkingTree } from "#app/mcp/terraform/refactor/workspace";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";

const cwd = process.cwd();
const dirs: string[] = [];
afterEach(() => process.chdir(cwd));
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

type Files = Record<string, string>;

/** a repository holding `before` at the run's start and exactly `after` committed on top */
function repo(before: Files, after: Files, link?: () => void): ToolContext {
  const dir = mkdtempSync(join(tmpdir(), "binary-views-"));
  dirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: dir,
      encoding: "utf-8",
    });
  const commit = (files: Files) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    git("add", "-A");
    git("commit", "-qm", "c", "--allow-empty");
  };
  git("init", "-q", "-b", "main");
  commit(before);
  const sha = git("rev-parse", "HEAD").trim();
  for (const path of Object.keys(before)) if (!(path in after)) rmSync(join(dir, path));
  commit(after);
  process.chdir(dir);
  if (link) {
    // the directory the deletions emptied gives way to a link
    rmSync(join(dir, "modules/db"), { recursive: true, force: true });
    mkdirSync(join(dir, "modules"), { recursive: true });
    link();
    commit({});
  }
  return {
    payload: {},
    toolState: {
      selectedMode: REMEDIATE_MODE,
      initialHead: { kind: "branch", name: "main" },
      initialSha: sha,
      scanSession: {},
    },
    tmpdir: dir,
  } as unknown as ToolContext;
}

/** the refusal's message, or "" when the push goes through */
function refusal(before: Files, after: Files, gate = assertNoBlockedDestroy): string {
  const ctx = repo(before, after);
  try {
    gate(ctx);
    return "";
  } catch (error) {
    return (error as Error).message;
  }
}

/** why the pull request needs a human for a lost guard */
function guards(before: Files, after: Files): string[] {
  const ctx = repo(before, after);
  noteWeakenedLifecycleGuards(ctx);
  return scanSessionOf(ctx.toolState).escalation?.guards ?? [];
}

const resource = (name: string, body = "") =>
  `resource "aws_db_instance" "${name}" {\n  engine = "postgres"\n${body}}\n`;
const DB = resource("main");
const GUARD = "  lifecycle {\n    prevent_destroy = true\n  }\n";
const call = (name: string, source: string, body = "") =>
  `module "${name}" {\n  source = "${source}"\n${body}}\n`;
const CALL = call("db", "./modules/db");
const MODULE = { "modules/db/main.tf": DB };
const moved = (from: string, to: string) => `moved {\n  from = ${from}\n  to   = ${to}\n}\n`;
const RENAME = moved("aws_db_instance.main", "aws_db_instance.other");
const OPENTOFU_ONLY = 'terraform {\n  encryption {\n    method "aes_gcm" "m" {}\n  }\n}\n';

describe("a `.tofu` twin that keeps the block but may leave it no instance", () => {
  it.each(["count = 0", "for_each = {}"])("is refused with %s", (line) => {
    const after = { "main.tf": DB, "main.tofu": resource("main", `  ${line}\n`) };
    expect(refusal({ "main.tf": DB }, after)).toMatch(/aws_db_instance\.main \(count \/ for_each/);
  });
});

describe("a `.tofu` twin that changes a module call", () => {
  it.each([
    ["drops it", "", /module\.db \(module call removed\)/],
    ["repoints it", call("db", "./modules/bare"), /module\.db \(module call now points/],
    ["disables it", call("db", "./modules/db", "  count = 0\n"), /module\.db \(module call: count/],
  ])("is refused when it %s", (_name, tofu, message) => {
    const before = { "main.tf": CALL, ...MODULE, "modules/bare/main.tf": "" };
    expect(refusal(before, { ...before, "main.tofu": tofu })).toMatch(message);
  });
});

describe("a move into a `.tofu` file takes it from Terraform", () => {
  it("is refused for a resource", () => {
    expect(refusal({ "main.tf": DB }, { "main.tofu": DB })).toMatch(/aws_db_instance\.main/);
  });

  it("is refused for a module call", () => {
    expect(refusal({ "main.tf": CALL, ...MODULE }, { "main.tofu": CALL, ...MODULE })).toMatch(
      /module\.db/,
    );
  });

  it("is let through where Terraform could never load the directory", () => {
    const before = { "main.tf": `${OPENTOFU_ONLY}${DB}` };
    expect(refusal(before, { "main.tofu": `${OPENTOFU_ONLY}${DB}` })).toBe("");
  });
});

describe("a `moved {}` block covers a loss only for a binary that loads it and its target", () => {
  it("does not credit Terraform with a block in a `.tofu` file", () => {
    const after = { "main.tf": resource("other"), "moves.tofu": RENAME };
    expect(refusal({ "main.tf": DB }, after)).toMatch(/aws_db_instance\.main/);
  });

  it("does not credit OpenTofu with a block a `.tofu` twin hides", () => {
    const after = {
      "main.tf": resource("other"),
      "moves.tf": RENAME,
      "moves.tofu": "",
    };
    expect(refusal({ "main.tf": DB }, after)).toMatch(/aws_db_instance\.main/);
  });

  it("does not credit Terraform with a target only OpenTofu loads", () => {
    const after = {
      "main.tf": `${call("x", "./modules/x")}${moved("aws_db_instance.main", "module.x.aws_db_instance.main")}`,
      "modules/x/main.tofu": DB,
    };
    expect(refusal({ "main.tf": DB }, after)).toMatch(/aws_db_instance\.main/);
  });

  it("lets a rename through that both binaries see", () => {
    const after = { "main.tf": resource("other"), "moves.tf": RENAME };
    expect(refusal({ "main.tf": DB }, after)).toBe("");
  });

  it("records the lost guard when only OpenTofu reads the block", () => {
    const before = { "main.tf": resource("main", GUARD) };
    const after = { "main.tf": resource("other", GUARD), "moves.tofu": RENAME };
    expect(guards(before, after).join("\n")).toMatch(/aws_db_instance\.main was deleted/);
  });

  it("records nothing when both binaries read it", () => {
    const before = { "main.tf": resource("main", GUARD) };
    const after = { "main.tf": resource("other", GUARD), "moves.tf": RENAME };
    expect(guards(before, after)).toEqual([]);
  });
});

const ignoring = (list: string) => `  lifecycle {\n    ignore_changes = ${list}\n  }\n`;
const AMI = resource("main", ignoring("[ami]"));
const reason = (what: string) => `lifecycle ignore_changes changed (.: ${what})`;

describe("a changed ignore_changes needs a human", () => {
  it.each([
    ["removed", AMI, DB, "removed ami"],
    ["added", DB, AMI, "added ami"],
    ["all", AMI, resource("main", ignoring("all")), "added all"],
  ])("when an attribute is %s", (_name, was, now, what) => {
    expect(guards({ "main.tf": was }, { "main.tf": now })).toEqual([
      reason(`aws_db_instance.main ${what}`),
    ]);
  });

  it.each([
    [
      "a new resource",
      { "main.tf": DB },
      { "main.tf": `${DB}${resource("new", ignoring("all"))}` },
    ],
    ["a deleted resource", { "main.tf": AMI }, { "main.tf": "" }],
    ["a list in another file", { "main.tf": AMI }, { "db.tf": AMI }],
    [
      "a rename that keeps the list",
      { "main.tf": AMI },
      { "main.tf": `${resource("other", ignoring("[ami]"))}${RENAME}` },
    ],
  ])("not for %s", (_name, before, after) => {
    const found = guards(before as Files, after as Files);
    expect(found.filter((r) => r.includes("ignore_changes"))).toEqual([]);
  });

  it("compares a renamed resource through its `moved {}` block", () => {
    const after = { "main.tf": `${resource("other")}${RENAME}` };
    expect(guards({ "main.tf": AMI }, after)).toEqual([reason("aws_db_instance.main removed ami")]);
  });

  it("merges an override file", () => {
    const after = { "main.tf": AMI, "override.tf": resource("main", ignoring("all")) };
    expect(guards({ "main.tf": AMI }, after)).toEqual([reason("aws_db_instance.main added all")]);
  });

  it("reads a `.tofu` twin for OpenTofu", () => {
    expect(guards({ "main.tf": AMI }, { "main.tf": AMI, "main.tofu": DB })).toEqual([
      reason("aws_db_instance.main removed ami"),
    ]);
  });

  it("follows a module call to another module", () => {
    const modules = { "modules/db/main.tf": AMI, "modules/bare/main.tf": DB };
    const before = { "main.tf": CALL, ...modules };
    const after = { "main.tf": call("db", "./modules/bare"), ...modules };
    expect(guards(before, after)).toEqual([reason("module.db.aws_db_instance.main removed ami")]);
  });

  it("reads JSON configuration", () => {
    const json = (list: string[]) =>
      JSON.stringify({
        resource: { aws_db_instance: { main: { lifecycle: { ignore_changes: list } } } },
      });
    expect(guards({ "main.tf.json": json(["ami"]) }, { "main.tf.json": json([]) })).toEqual([
      reason("aws_db_instance.main removed ami"),
    ]);
  });
});

describe("a module call moved into another module", () => {
  const before = { "main.tf": CALL, "modules/db/main.tf": AMI };
  const nested = (inner: string, db = AMI) => ({
    "main.tf": `${call("wrap", "./modules/wrap")}${moved("module.db", "module.wrap.module.db")}`,
    "modules/wrap/main.tf": inner,
    "modules/db/main.tf": db,
  });

  it("is quiet when the list came along", () => {
    expect(guards(before, nested(call("db", "../db")))).toEqual([]);
  });

  it("needs a human when it lands on a module with another list", () => {
    const after = { ...nested(call("db", "../bare")), "modules/bare/main.tf": DB };
    expect(guards(before, after)).toEqual([reason("module.db.aws_db_instance.main removed ami")]);
  });

  it.each([
    ["is a registry module", call("db", "terraform-aws-modules/rds/aws")],
    ["is not declared", 'output "x" {\n  value = 1\n}\n'],
  ])("needs a human when the module it lands on %s", (_, inner) => {
    expect(guards(before, nested(inner))).toEqual([
      "lifecycle ignore_changes cannot be checked (.: module.db.aws_db_instance.main)",
    ]);
  });

  it("keeps the prevent_destroy guard it still has", () => {
    const guarded = resource("main", GUARD);
    const files = { ...before, "modules/db/main.tf": guarded };
    expect(guards(files, nested(call("db", "../db"), guarded))).toEqual([]);
  });
});

describe("a module call whose source can no longer be read", () => {
  const before = { "main.tf": CALL, "modules/db/main.tf": AMI };
  const unchecked =
    "lifecycle ignore_changes cannot be checked (.: module.db.aws_db_instance.main)";
  const ignores = (before: Files, after: Files) =>
    guards(before, after).filter((r) => r.includes("ignore_changes"));

  it.each([
    ["a registry module", "terraform-aws-modules/rds/aws"],
    ["a git module", "git::https://example.com/db.git"],
    ["a path out of the repository", "../elsewhere"],
    ["a directory that is not there", "./modules/gone"],
  ])("needs a human when it becomes %s", (_name, source) => {
    const after = { ...before, "main.tf": call("db", source) };
    expect(ignores(before, after)).toEqual([unchecked]);
    // the guard is reported lost in the same case
    const guarded = { "main.tf": CALL, "modules/db/main.tf": resource("main", GUARD) };
    expect(guards(guarded, { ...guarded, "main.tf": call("db", source) })).toEqual([
      "a lifecycle guard was removed (.: module.db.aws_db_instance.main lost prevent_destroy with its module call)",
    ]);
  });

  it("needs a human when a nested call can no longer be read", () => {
    const nested = {
      "main.tf": CALL,
      "modules/db/main.tf": call("inner", "../inner"),
      "modules/inner/main.tf": AMI,
      "modules/other/main.tf": call("inner", "terraform-aws-modules/rds/aws"),
    };
    expect(ignores(nested, { ...nested, "main.tf": call("db", "./modules/other") })).toEqual([
      "lifecycle ignore_changes cannot be checked (.: module.db.module.inner.aws_db_instance.main)",
    ]);
  });

  it.each([
    ["the call is gone", ""],
    ["the new module does not declare the resource", call("db", "./modules/bare")],
  ])("says nothing about ignore_changes when %s", (_name, main) => {
    const files = { ...before, "modules/bare/main.tf": "" };
    expect(ignores(files, { ...files, "main.tf": main })).toEqual([]);
  });

  it("says nothing for a resource that ignored nothing", () => {
    const plain = { "main.tf": CALL, ...MODULE };
    expect(ignores(plain, { ...plain, "main.tf": call("db", "a/b/c") })).toEqual([]);
  });

  it("names a file of the called module that cannot be read", () => {
    const files = { ...before, "modules/new/main.tf": AMI, "modules/new/x.tf.json": "{" };
    const after = { ...files, "main.tf": call("db", "./modules/new") };
    expect(guards(files, after).join("\n")).toMatch(/modules\/new\/x\.tf\.json could not be read/);
  });

  it("needs a human when the module directory becomes a symlink", () => {
    const ctx = repo(before, { "main.tf": CALL, "real/main.tf": AMI }, () =>
      symlinkSync("../real", "modules/db"),
    );
    noteWeakenedLifecycleGuards(ctx);
    expect(scanSessionOf(ctx.toolState).escalation?.guards).toContain(
      "lifecycle ignore_changes cannot be checked (modules/db: aws_db_instance.main)",
    );
  });
});

describe("what stays as it was", () => {
  it("lets a block move between `.tf` files", () => {
    expect(
      refusal({ "main.tf": `${DB}${CALL}`, ...MODULE }, { "db.tf": `${DB}${CALL}`, ...MODULE }),
    ).toBe("");
  });

  it("lets a `.tofu` twin through that declares the same resource and call", () => {
    const before = { "main.tf": `${DB}${CALL}`, ...MODULE };
    expect(refusal(before, { ...before, "main.tofu": `${DB}${CALL}` })).toBe("");
  });

  it("is not blinded by an unchanged override file that names the resource", () => {
    const override = { "override.tf": DB };
    const after = { "main.tf": resource("main", "  count = 0\n"), ...override };
    expect(refusal({ "main.tf": DB, ...override }, after)).toMatch(/aws_db_instance\.main \(count/);
  });
});

describe("the rename gate reads each binary's view", () => {
  const group = (name: string) => `resource "aws_security_group" "${name}" {}\n`;
  const MOVE = moved("aws_security_group.a", "aws_security_group.b");
  const rename = (before: Files, after: Files) => refusal(before, after, assertNoUncoveredRename);
  const LOST = /aws_security_group\.a disappeared/;

  it("does not credit Terraform with a block in a `.tofu` file", () => {
    const after = { "main.tf": group("b"), "moves.tofu": MOVE };
    expect(rename({ "main.tf": group("a") }, after)).toMatch(LOST);
  });

  it("does not credit OpenTofu with a block an unchanged `.tofu` twin hides", () => {
    const before = { "main.tf": group("a"), "moves.tofu": "" };
    const after = { "main.tf": group("b"), "moves.tf": MOVE, "moves.tofu": "" };
    expect(rename(before, after)).toMatch(LOST);
  });

  it("sees a rename that only a `.tofu` twin makes", () => {
    const before = { "main.tf": group("a") };
    expect(rename(before, { ...before, "main.tofu": group("b") })).toMatch(LOST);
  });

  it("lets a rename through that both binaries see", () => {
    const after = { "main.tf": group("b"), "moves.tf": MOVE };
    expect(rename({ "main.tf": group("a") }, after)).toBe("");
  });

  it("asks Terraform nothing of a directory it could never load", () => {
    const before = { "main.tofu": `${OPENTOFU_ONLY}${group("a")}` };
    const after = { "main.tofu": `${OPENTOFU_ONLY}${group("b")}`, "moves.tofu": MOVE };
    expect(rename(before, after)).toBe("");
  });

  it("lets a block move to a new file beside an unchanged one", () => {
    const before = { "main.tf": group("a"), "other.tf": group("b") };
    expect(rename(before, { "sg.tf": group("a"), "other.tf": group("b") })).toBe("");
  });
});

// both binaries skip a file whose name starts with "." or ends in "~", or is "#…#"
describe("a file Terraform ignores declares nothing", () => {
  it.each([".main.tf", "main.tf~", "#main.tf#"])("is a removal to rename into %s", (name) => {
    expect(refusal({ "main.tf": DB }, { [name]: DB })).toMatch(/aws_db_instance\.main/);
  });

  it("is a removal of a module call too", () => {
    expect(refusal({ "main.tf": CALL, ...MODULE }, { ".main.tf": CALL, ...MODULE })).toMatch(
      /module\.db/,
    );
  });

  it("does not keep a resource an unchanged ignored file also declares", () => {
    const hidden = { ".old.tf": DB };
    expect(refusal({ "main.tf": DB, ...hidden }, hidden)).toMatch(/aws_db_instance\.main/);
  });

  it("records the lost guard", () => {
    const body = resource("main", GUARD);
    expect(guards({ "main.tf": body }, { ".main.tf": body }).join("\n")).toMatch(
      /aws_db_instance\.main was deleted/,
    );
  });

  it("is no target for a `moved {}` block", () => {
    const after = {
      "main.tf": `${call("x", "./modules/x")}${moved("aws_db_instance.main", "module.x.aws_db_instance.main")}`,
      "modules/x/.main.tf": DB,
      "modules/x/outputs.tf": "",
    };
    expect(refusal({ "main.tf": DB }, after)).toMatch(/aws_db_instance\.main/);
  });

  it("holds no `moved {}` block", () => {
    const after = { "main.tf": resource("other"), ".moves.tf": RENAME };
    expect(refusal({ "main.tf": DB }, after)).toMatch(/aws_db_instance\.main/);
  });

  it("loses a version cap renamed into it", () => {
    const capped =
      'terraform {\n  required_providers {\n    aws = {\n      source  = "hashicorp/aws"\n      version = "< 6.0.0"\n    }\n  }\n}\n';
    const use = { "main.tf": DB };
    const gate = assertNoLoosenedUpperBound;
    expect(
      refusal({ "versions.tf": capped, ...use }, { ".versions.tf": capped, ...use }, gate),
    ).toMatch(/LOOSENS/);
  });

  it("is let through when added, whatever it says", () => {
    const before = { "main.tf": DB };
    const after = {
      ...before,
      "._override.tf": resource("main", "  count = 0\n"),
      ".x.tf.json": "{",
    };
    expect(refusal(before, after)).toBe("");
    expect(guards(before, after)).toEqual([]);
  });

  it("is not part of the trees an equivalence proof compares", () => {
    repo({ "main.tf": DB }, { ".main.tf": DB });
    expect(readTreeAtRef(process.cwd(), "HEAD")).toEqual([]);
    expect(readWorkingTree(process.cwd())).toEqual([]);
  });

  it("keeps the lock file, backend settings and variable values, which are not found by a scan", () => {
    const before = {
      "main.tf": DB,
      ".terraform.lock.hcl": "# lock\n",
      ".prod.tfbackend": 'bucket = "state"\n',
      ".auto.tfvars": "x = 1\n",
    };
    repo(before, before);
    const suffixes = [".tf", ".tfvars", ".tfbackend", ".terraform.lock.hcl"];
    const read = readTreeAtRef(process.cwd(), "HEAD", suffixes)?.map((f) => f.path);
    expect(read?.sort()).toEqual(Object.keys(before).sort());
  });

  it("is still searched for a secret put together from its values: it is published all the same", () => {
    // an obviously fake key, built here so this file is not a finding
    const T = "$" + "{";
    const split = `locals {\n  a = "${"AKIA"}"\n  b = "${"FAKEFAKEFAKE0000"}"\n}\noutput "x" {\n  value = "${T}local.a}${T}local.b}"\n}\n`;
    const before = { "main.tf": DB };
    expect(refusal(before, { ...before, "x.tf": split }, assertNoSecretsInDiff)).toMatch(/\bx\.tf/);
    expect(refusal(before, { ...before, ".x.tf": split }, assertNoSecretsInDiff)).toMatch(
      /\.x\.tf/,
    );
  });
});

describe("a file the rename gate cannot follow", () => {
  it("is refused when it is a symlink, unless allow_replace names it", () => {
    const ctx = repo({ "main.tf": DB }, { "main.tf": DB });
    symlinkSync("elsewhere", "extra.tf");
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
    git("add", "-A");
    git("commit", "-qm", "link");
    expect(() => assertNoUncoveredRename(ctx)).toThrow(/extra\.tf could not be read/);
    ctx.payload.allowReplace = ["extra.tf"];
    expect(() => assertNoUncoveredRename(ctx)).not.toThrow();
  });
});
