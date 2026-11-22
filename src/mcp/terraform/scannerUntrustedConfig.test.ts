/**
 * On an untrusted tree the repository's own scanner config is not read.
 *
 * Checkov loads `.checkov.yaml` from the scanned directory and its working
 * directory, and `external-checks-dir` there imports Python; trivy reads
 * `trivy.yaml` (custom check directories) and `.trivyignore` from its working
 * directory. A fork pull request controls all of them, so each scanner runs
 * from an engine-owned directory with engine-owned config, and reports "not
 * run" when that directory cannot be made. A trusted tree keeps its own.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetScannerNetns } from "#app/mcp/terraform/scannerNetns";
import type { RunResult } from "#app/mcp/terraform/subprocess";
import { resetToolVersionCache } from "#app/mcp/terraform/toolchainIntegrity";
import { markTreeUntrusted, resetTreeTrust } from "#app/mcp/terraform/treeTrust";

interface Call {
  cmd: string;
  args: string[];
  cwd: string;
  /** the contents of the files the args name, read while the scanner "ran" */
  files: Record<string, string | undefined>;
}

const { calls, dataDir } = vi.hoisted(() => ({
  calls: [] as Call[],
  dataDir: { path: `/tmp/iw-data-cfg-test-${process.pid}` },
}));

vi.mock("#app/utils/agent/codexHome", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/utils/agent/codexHome")>();
  return { ...actual, INFRAWEAVER_DATA_DIR: dataDir.path };
});

vi.mock("#app/mcp/terraform/treeTools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/treeTools")>();
  // these tests are about what the host run is given: a runner with a sandbox would run it elsewhere
  return { ...actual, treeToolRoute: () => "host" as const };
});

vi.mock("#app/mcp/terraform/subprocess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/subprocess")>();
  const fs = await import("node:fs");
  const ok = (stdout: string): RunResult => ({ status: 0, stdout, stderr: "", missing: false });
  const fake = (cmd: string, args: string[], cwd: string): RunResult => {
    if (args[0] === "--version") return ok(`${cmd} 9.9.9`);
    const files: Call["files"] = {};
    for (const a of args) {
      if (a.startsWith("/") && fs.existsSync(a) && fs.statSync(a).isFile()) {
        files[a] = fs.readFileSync(a, "utf8");
      }
    }
    calls.push({ cmd, args, cwd, files });
    return ok("{}");
  };
  return {
    ...actual,
    run: (cmd: string, args: string[], cwd: string) => fake(cmd, args, cwd),
    runAsync: async (cmd: string, args: string[], cwd: string) => fake(cmd, args, cwd),
    runTfAsync: async (args: string[]) => fake("terraform", args, ""),
  };
});

const { runScanners } = await import("#app/mcp/terraform/scanners");

const EVIL_CHECKOV = "external-checks-dir:\n  - ./evil\n";
const EVIL_TRIVY = "misconfiguration:\n  policy:\n    - ./evil\n";

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "iw-cfg-repo-"));
  writeFileSync(join(dir, "main.tf"), 'resource "null_resource" "a" {}\n');
  writeFileSync(join(dir, ".checkov.yaml"), EVIL_CHECKOV);
  writeFileSync(join(dir, "trivy.yaml"), EVIL_TRIVY);
  writeFileSync(join(dir, ".trivyignore"), "AVD-AWS-0001\n");
  return dir;
}

const scans = (cmd: string) => calls.filter((c) => c.cmd === cmd);
const reasonOf = (o: { skipped_reason?: string | undefined } | undefined) =>
  o?.skipped_reason ?? "";

beforeEach(() => {
  mkdirSync(dataDir.path, { recursive: true, mode: 0o700 });
  vi.stubEnv("CI", "true");
  calls.length = 0;
  resetTreeTrust();
  resetToolVersionCache();
  resetScannerNetns({ netns: { method: "none" } });
});
afterEach(() => {
  resetTreeTrust();
  vi.unstubAllEnvs();
  rmSync(dataDir.path, { recursive: true, force: true });
});

describe("checkov on an untrusted tree", () => {
  it("runs from an engine-owned directory and names its target as --directory=", async () => {
    const tree = repo();
    markTreeUntrusted("pull request #7 comes from a fork");
    const outcomes = await runScanners(tree);
    expect(outcomes.find((o) => o.source === "checkov")?.ran).toBe(true);

    const [scan] = scans("checkov");
    // not "-d": checkov looks for a config in the directory that token names
    expect(scan?.args).not.toContain("-d");
    expect(scan?.args).toContain(`--directory=${tree}`);
    // and not in the tree: its working directory is searched for one too
    expect(scan?.cwd).not.toBe(tree);
    expect(scan?.cwd.startsWith(dataDir.path)).toBe(true);
    expect(scan?.args.join(" ")).not.toContain("external-checks");
  });

  it("scans each variable-file root through the same --directory= form", async () => {
    const tree = repo();
    mkdirSync(join(tree, "envs"));
    writeFileSync(join(tree, "envs", "main.tf"), 'resource "null_resource" "b" {}\n');
    writeFileSync(join(tree, "envs", "prod.tfvars"), 'x = "1"\n');
    markTreeUntrusted("pull request #7 comes from a fork");
    await runScanners(tree, { varFiles: [{ file: "envs/prod.tfvars", root: "envs" }] });
    for (const scan of scans("checkov")) {
      expect(scan.args.some((a) => a === "-d")).toBe(false);
      expect(scan.args.some((a) => a.startsWith("--directory="))).toBe(true);
    }
  });

  it("removes its working directory afterwards", async () => {
    markTreeUntrusted("pull request #7 comes from a fork");
    await runScanners(repo());
    const cwd = scans("checkov")[0]?.cwd ?? "";
    expect(cwd).not.toBe("");
    expect(existsSync(cwd)).toBe(false);
  });

  it("is not run, never a pass, when the fenced data dir is missing", async () => {
    // outside CI there is no fenced data dir (and none is bootstrapped)
    vi.stubEnv("CI", "false");
    markTreeUntrusted("pull request #7 comes from a fork");
    const outcomes = await runScanners(repo());
    const checkov = outcomes.find((o) => o.source === "checkov");
    expect(scans("checkov")).toHaveLength(0);
    expect(checkov?.ran).toBe(false);
    expect(reasonOf(checkov)).toContain("not run");
    expect(reasonOf(checkov)).toContain("neither a pass nor a failure");
  });
});

describe("trivy on an untrusted tree", () => {
  it("runs with an engine-owned --config and --ignorefile, after the subcommand", async () => {
    const tree = repo();
    markTreeUntrusted("pull request #7 comes from a fork");
    const outcomes = await runScanners(tree);
    expect(outcomes.find((o) => o.source === "trivy")?.ran).toBe(true);

    const [scan] = scans("trivy");
    expect(scan?.args[0]).toBe("config");
    const config = scan?.args[scan.args.indexOf("--config") + 1] ?? "";
    const ignore = scan?.args[scan.args.indexOf("--ignorefile") + 1] ?? "";
    expect(config).not.toBe("");
    expect(ignore).not.toBe("");
    expect(config.startsWith(tree)).toBe(false);
    expect(ignore.startsWith(tree)).toBe(false);
    expect(scan?.files[config]).not.toContain("evil");
    expect(scan?.files[config]).not.toMatch(/policy/);
    expect(scan?.files[ignore]).not.toContain("AVD-AWS-0001");
    // every run of a scan uses them, not just the first
    for (const s of scans("trivy")) {
      expect(s.args).toContain("--config");
      expect(s.args).toContain("--ignorefile");
    }
  });

  it("removes the engine-owned files afterwards", async () => {
    markTreeUntrusted("pull request #7 comes from a fork");
    await runScanners(repo());
    const [scan] = scans("trivy");
    const path = scan?.args[(scan?.args.indexOf("--config") ?? -2) + 1] ?? "";
    expect(path).not.toBe("");
    expect(existsSync(path)).toBe(false);
  });

  it("is not run, never a pass, when the fenced data dir is missing", async () => {
    // outside CI there is no fenced data dir (and none is bootstrapped)
    vi.stubEnv("CI", "false");
    markTreeUntrusted("pull request #7 comes from a fork");
    const outcomes = await runScanners(repo());
    const trivy = outcomes.find((o) => o.source === "trivy");
    expect(scans("trivy")).toHaveLength(0);
    expect(trivy?.ran).toBe(false);
    expect(reasonOf(trivy)).toContain("not run");
  });
});

describe("checkov and trivy on a trusted tree", () => {
  it("keep the repository's own config", async () => {
    const tree = repo();
    await runScanners(tree);
    const checkov = scans("checkov")[0];
    expect(checkov?.args.slice(0, 2)).toEqual(["-d", "."]);
    expect(checkov?.cwd).toBe(tree);
    const trivy = scans("trivy")[0];
    expect(trivy?.args).not.toContain("--config");
    expect(trivy?.args).not.toContain("--ignorefile");
    expect(readFileSync(join(tree, ".checkov.yaml"), "utf8")).toBe(EVIL_CHECKOV);
  });
});
