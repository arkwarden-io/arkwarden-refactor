// The push guardrail reading a real repository. In its own file: it changes directory, which the
// Stryker worker threads refuse. The values are obviously fake literals.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { assertNoSecretsInDiff } from "#app/mcp/guardrails/secretScan";
import type { ToolContext } from "#app/mcp/server";

const locals = `locals {\n  a = "AKIA"\n  b = "FAKEFAKEFAKE0000"\n}\n`;
// spelled so these are not read as JavaScript templates
const T = "$" + "{";
const use = `output "x" {\n  value = "${T}local.a}${T}local.b}"\n}\n`;

describe("the push guardrail reads the unchanged files of a changed directory", () => {
  const scratch = mkdtempSync(join(tmpdir(), "secret-refs-"));
  const savedCwd = process.cwd();
  afterAll(() => {
    process.chdir(savedCwd);
    rmSync(scratch, { recursive: true, force: true });
  });

  it("refuses a reference that completes a key held in an untouched file", () => {
    const repo = join(scratch, "repo");
    mkdirSync(join(repo, "m"), { recursive: true });
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@e.com", "-c", "commit.gpgsign=false", ...args],
        { cwd: repo, encoding: "utf8" },
      ).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "m", "locals.tf"), locals);
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "m", "main.tf"), use);
    git("add", ".");
    git("commit", "-qm", "use");
    process.chdir(repo);
    const ctx = {
      payload: { event: {}, push: "restricted" },
      toolState: {
        selectedMode: "Remediate",
        initialHead: { kind: "detached", sha: base },
        initialSha: base,
      },
      tmpdir: scratch,
    } as unknown as ToolContext;
    expect(() => assertNoSecretsInDiff(ctx)).toThrow("m/main.tf:2 (aws-access-key-id)");
  });

  it("refuses a variables file that completes a key in an untouched configuration", () => {
    const repo = join(scratch, "vars");
    mkdirSync(join(repo, "m"), { recursive: true });
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@e.com", "-c", "commit.gpgsign=false", ...args],
        { cwd: repo, encoding: "utf8" },
      ).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "m", "main.tf"), `x = "AKIA${T}var.b}"\n`);
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "m", "terraform.tfvars"), 'b = "FAKEFAKEFAKE0000"\n');
    git("add", "-f", ".");
    git("commit", "-qm", "vars");
    process.chdir(repo);
    const ctx = {
      payload: { event: {}, push: "restricted" },
      toolState: {
        selectedMode: "Remediate",
        initialHead: { kind: "detached", sha: base },
        initialSha: base,
      },
      tmpdir: scratch,
    } as unknown as ToolContext;
    expect(() => assertNoSecretsInDiff(ctx)).toThrow("m/main.tf:1 (aws-access-key-id)");
  });
});

describe("the push guardrail follows module calls across directories", () => {
  const scratch = mkdtempSync(join(tmpdir(), "secret-modules-"));
  const savedCwd = process.cwd();
  afterAll(() => {
    process.chdir(savedCwd);
    rmSync(scratch, { recursive: true, force: true });
  });

  const moduleFile = `variable "a" {}\nvariable "b" {}\nx = "${T}var.a}${T}var.b}"\n`;
  const callerFile = (a: string, b: string) =>
    `module "m" {\n  source = "../../modules/m"\n  a = "${a}"\n  b = "${b}"\n}\n`;
  const real = callerFile("AKIA", "FAKEFAKEFAKE0000");

  // the block's key spelled with an escape, which no search for the word finds
  const json = `{"\\u006dodule":{"m":{"source":"../../modules/m","a":"AKIA","b":"FAKEFAKEFAKE0000"}}}`;

  it.each([
    ["the caller", [moduleFile, callerFile("d", "e")], [moduleFile, real]],
    ["the module", ["y = 1\n", real], [moduleFile, real]],
    ["a module that an escaped JSON caller fills", ["y = 1\n", json], [moduleFile, json]],
  ])("refuses a push that changes only %s", (name, was, now) => {
    const repo = join(scratch, name.replaceAll(" ", "-"));
    const callerName = was[1]?.startsWith("{") ? "main.tf.json" : "main.tf";
    mkdirSync(join(repo, "modules", "m"), { recursive: true });
    mkdirSync(join(repo, "envs", "prod"), { recursive: true });
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@e.com", "-c", "commit.gpgsign=false", ...args],
        { cwd: repo, encoding: "utf8" },
      ).trim();
    const commit = ([mod, caller]: string[]) => {
      writeFileSync(join(repo, "modules", "m", "main.tf"), mod as string);
      writeFileSync(join(repo, "envs", "prod", callerName), caller as string);
      git("add", ".");
      git("commit", "-qm", "c");
    };
    git("init", "-q", "-b", "main");
    commit(was);
    const base = git("rev-parse", "HEAD");
    commit(now);
    process.chdir(repo);
    const ctx = {
      payload: { event: {}, push: "restricted" },
      toolState: {
        selectedMode: "Remediate",
        initialHead: { kind: "detached", sha: base },
        initialSha: base,
      },
      tmpdir: scratch,
    } as unknown as ToolContext;
    expect(() => assertNoSecretsInDiff(ctx)).toThrow("modules/m/main.tf:3 (aws-access-key-id)");
  });
});
