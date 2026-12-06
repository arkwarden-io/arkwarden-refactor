import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { runScannersMock } = vi.hoisted(() => ({ runScannersMock: vi.fn(async () => []) }));
vi.mock("#app/mcp/terraform/scanners", () => ({ runScanners: runScannersMock }));

import { parseTerraformPlanFile } from "#app/mcp/terraform/plan";
import { clearScannerCache, runScannersCached, treeHash } from "#app/mcp/terraform/scannerCache";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "scancache-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  clearScannerCache();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("treeHash — the cache's self-invalidation property", () => {
  it("is stable for an unchanged tree + toolchain", () => {
    const d = tmp();
    writeFileSync(join(d, "main.tf"), 'resource "aws_s3_bucket" "b" {}\n');
    expect(treeHash(d, "sig")).toBe(treeHash(d, "sig"));
  });

  it("CHANGES when a file's content changes (so a fix always busts the cache)", () => {
    const d = tmp();
    const f = join(d, "main.tf");
    writeFileSync(f, 'resource "aws_s3_bucket" "b" {}\n');
    const before = treeHash(d, "sig");
    writeFileSync(f, 'resource "aws_s3_bucket" "b" { acl = "private" }\n');
    expect(treeHash(d, "sig")).not.toBe(before);
  });

  it("changes when a new Terraform file appears", () => {
    const d = tmp();
    writeFileSync(join(d, "main.tf"), "x = 1\n");
    const before = treeHash(d, "sig");
    writeFileSync(join(d, "extra.tf"), "y = 2\n");
    expect(treeHash(d, "sig")).not.toBe(before);
  });

  // the scanners read variable values and JSON-syntax configuration too: a PR
  // that only flips a value in terraform.tfvars must not be served the cached
  // scan of the tree before it.
  it.each([
    ["terraform.tfvars", "public = false\n", "public = true\n"],
    ["prod.auto.tfvars.json", '{"public": false}\n', '{"public": true}\n'],
    ["s3.tf.json", '{"resource": {}}\n', '{"resource": {"aws_s3_bucket": {}}}\n'],
    ["main.tofu", "x = 1\n", "x = 2\n"],
  ])("changes when %s changes, with the .tf files untouched", (name, before, after) => {
    const d = tmp();
    writeFileSync(join(d, "main.tf"), "x = 1\n");
    writeFileSync(join(d, name), before);
    const key = treeHash(d, "sig");
    writeFileSync(join(d, name), after);
    expect(treeHash(d, "sig")).not.toBe(key);
  });

  // a multi-language scan reads the other frameworks' files too, and the key held
  // Terraform only: an edit to a manifest or a Dockerfile was served the scan before it.
  it.each([
    ["kubernetes", "deploy/app.yaml", "kind: Pod\n", "kind: Deployment\n"],
    ["cloudformation", "stack.json", '{"Resources": {}}\n', '{"Resources": {"B": {}}}\n'],
    ["bicep", "infra/main.bicep", "param a string\n", "param b string\n"],
    ["dockerfile", "svc/Dockerfile", "FROM alpine\n", "FROM alpine\nUSER root\n"],
  ])(
    "treats a %s file as part of the tree only when that framework is enabled",
    async (fw, name, before, after) => {
      runScannersMock.mockClear();
      const d = tmp();
      writeFileSync(join(d, "main.tf"), "x = 1\n");
      mkdirSync(join(d, dirname(name)), { recursive: true });
      writeFileSync(join(d, name), before);
      const terraformOnly = { checkovFrameworks: ["terraform", "terraform_json"] };
      const withFramework = { checkovFrameworks: ["terraform", "terraform_json", fw] };
      await runScannersCached(d, terraformOnly);
      await runScannersCached(d, withFramework);
      expect(runScannersMock).toHaveBeenCalledTimes(2);
      writeFileSync(join(d, name), after);
      await runScannersCached(d, terraformOnly); // the edit is outside what it scans: a hit
      expect(runScannersMock).toHaveBeenCalledTimes(2);
      await runScannersCached(d, withFramework); // the edit is inside what it scans: a miss
      expect(runScannersMock).toHaveBeenCalledTimes(3);
    },
  );

  it("changes when the toolchain signature changes (different selected tools)", () => {
    const d = tmp();
    writeFileSync(join(d, "main.tf"), "x = 1\n");
    expect(treeHash(d, "sigA")).not.toBe(treeHash(d, "sigB"));
  });
});

describe("runScannersCached — what is kept", () => {
  const ran = (source: "trivy" | "tflint") => ({ source, ran: true, concerns: [] });

  // the suites below expect the file-level default: a scan that finds nothing
  afterEach(() => {
    runScannersMock.mockReset();
    runScannersMock.mockResolvedValue([] as never);
  });

  it("does not keep a scan in which a scanner failed to run, so the next call retries it", async () => {
    const d = tmp();
    writeFileSync(join(d, "main.tf"), 'resource "x" "y" {}\n');
    runScannersMock.mockReset();
    runScannersMock
      .mockResolvedValueOnce([
        {
          source: "trivy",
          ran: false,
          skipped_reason: "trivy exited 124 without a report: timed out",
          concerns: [],
        },
      ] as never)
      .mockResolvedValueOnce([ran("trivy")] as never);

    const first = await runScannersCached(d);
    const second = await runScannersCached(d);
    const third = await runScannersCached(d);

    expect(runScannersMock).toHaveBeenCalledTimes(2);
    expect(first[0]?.ran).toBe(false);
    expect(second[0]?.ran).toBe(true);
    expect(third).toBe(second);
  });

  it("keeps a scan in which a scanner is merely not installed", async () => {
    const d = tmp();
    writeFileSync(join(d, "main.tf"), 'resource "x" "y" {}\n');
    runScannersMock.mockReset();
    runScannersMock.mockResolvedValue([
      { source: "checkov", ran: false, skipped_reason: "checkov not installed", concerns: [] },
      ran("tflint"),
    ] as never);

    const first = await runScannersCached(d);
    expect(await runScannersCached(d)).toBe(first);
    expect(runScannersMock).toHaveBeenCalledTimes(1);
  });

  it("shares one run between callers that ask for the same tree at the same time", async () => {
    const d = tmp();
    writeFileSync(join(d, "main.tf"), 'resource "x" "y" {}\n');
    runScannersMock.mockReset();
    runScannersMock.mockResolvedValue([ran("tflint")] as never);

    const [a, b] = await Promise.all([runScannersCached(d), runScannersCached(d)]);

    expect(runScannersMock).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  it("re-scans when only a scanner's configuration file changed", async () => {
    const d = tmp();
    writeFileSync(join(d, "main.tf"), 'resource "x" "y" {}\n');
    runScannersMock.mockReset();
    runScannersMock.mockImplementation(async () => [ran("tflint")] as never);

    await runScannersCached(d);
    writeFileSync(join(d, ".trivyignore"), "AVD-AWS-0001\n");
    await runScannersCached(d);

    expect(runScannersMock).toHaveBeenCalledTimes(2);
  });
});

describe("runScannersCached — the git index is part of the key", () => {
  it("re-scans when a state file is staged or untracked with no .tf change", async () => {
    const d = tmp();
    const git = (...args: string[]): void => {
      execFileSync("git", args, { cwd: d, stdio: "ignore" });
    };
    git("init", "-q");
    writeFileSync(join(d, "main.tf"), "x = 1\n");
    writeFileSync(join(d, "terraform.tfstate"), "{}");
    // earlier tests leave a mockResolvedValue behind that returns one shared
    // array; this test tells scans apart by identity, so each scan gets its own
    runScannersMock.mockReset();
    runScannersMock.mockImplementation(async () => [] as never);

    const untracked = await runScannersCached(d);
    expect(await runScannersCached(d)).toBe(untracked);
    expect(runScannersMock).toHaveBeenCalledTimes(1);

    git("add", "-f", "terraform.tfstate");
    const tracked = await runScannersCached(d);
    expect(runScannersMock).toHaveBeenCalledTimes(2);
    expect(tracked).not.toBe(untracked);

    // back to the untracked index: its own scan, never the tracked one
    git("rm", "-q", "--cached", "terraform.tfstate");
    expect(await runScannersCached(d)).toBe(untracked);
  });
});

describe("runScannersCached — the supplied plan is part of the key", () => {
  const planWith = (name: string) =>
    parseTerraformPlanFile(
      JSON.stringify({
        format_version: "1.2",
        resource_changes: [
          {
            address: "azurerm_storage_account.logs",
            type: "azurerm_storage_account",
            name: "logs",
            change: { actions: ["create"], before: null, after: { name }, after_unknown: {} },
          },
        ],
      }),
    );

  it("re-scans for a different plan or for none, and serves the same plan from the cache", async () => {
    const d = tmp();
    writeFileSync(join(d, "main.tf"), 'resource "azurerm_storage_account" "logs" {}\n');
    runScannersMock.mockReset();
    runScannersMock.mockImplementation(async () => [] as never);

    const first = await runScannersCached(d, { plan: planWith("st-One") });
    // an equal plan parsed again is the same plan: served from the cache
    expect(await runScannersCached(d, { plan: planWith("st-One") })).toBe(first);
    expect(runScannersMock).toHaveBeenCalledTimes(1);

    // a plan that differs in one planned name is another scan
    await runScannersCached(d, { plan: planWith("st-Two") });
    expect(runScannersMock).toHaveBeenCalledTimes(2);

    // and so is the same tree with no plan: never served a plan's findings
    await runScannersCached(d);
    expect(runScannersMock).toHaveBeenCalledTimes(3);
  });
});
