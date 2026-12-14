import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const secretScan = vi.hoisted(() => ({
  scanAddedSecrets: vi.fn(async () => ({ ran: false, reason: "not under test", concerns: [] })),
}));
vi.mock("#app/mcp/terraform/secretScan", () => secretScan);

import { writeBaseline } from "#app/mcp/terraform/baseline";
import {
  type GateScanContext,
  runGateScan,
  type ScanScanners,
  scanGate,
} from "#app/mcp/terraform/gateScan";
import { buildConcern, type Concern, concernKeyOf } from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";
import { parseToolSelection } from "#app/utils/config/toolSelection";

const tempDirs: string[] = [];

function makeDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-gate-scan-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeCtx(cwd: string, payload: Record<string, unknown> = {}): GateScanContext {
  return {
    payload: { cwd, toolsEnabled: parseToolSelection("all"), ...payload },
    tmpdir: makeDir(),
  } as unknown as GateScanContext;
}

function concern(rule: string, file: string, severity: Concern["severity"]): Concern {
  return buildConcern({
    source: "trivy",
    rule,
    file,
    line: 2,
    severity,
    category: "security",
    evidence: `${rule} flagged`,
    remediation_hint: null,
  });
}

function fakeScanners(concerns: Concern[], changed: Set<string> | null = null) {
  const runScannersCached = vi.fn(async () => [{ source: "trivy" as const, ran: true, concerns }]);
  return {
    runScannersCached,
    changedTerraformFiles: () => changed,
  } satisfies ScanScanners;
}

const TF = 'resource "aws_s3_bucket" "b" {\n  bucket = "x"\n}\n';

describe("runGateScan", () => {
  it("applies the CONFIGURED threshold, whatever an agent scan later asks for", async () => {
    const cwd = makeDir({ "main.tf": TF });
    const high = concern("AVD-AWS-0001", "main.tf", "high");
    const low = concern("AVD-AWS-0002", "main.tf", "low");
    const ctx = makeCtx(cwd, { severityThreshold: "high" });

    const gate = await runGateScan(ctx, fakeScanners([high, low]));

    expect(gate?.map((c) => c.id)).toEqual([high.id]);
  });

  it("defaults to low, the same default terraform_scan uses", async () => {
    const cwd = makeDir({ "main.tf": TF });
    const low = concern("AVD-AWS-0002", "main.tf", "low");
    const info = concern("AVD-AWS-0003", "main.tf", "info");

    const gate = await runGateScan(makeCtx(cwd), fakeScanners([low, info]));

    expect(gate?.map((c) => c.id)).toEqual([low.id]);
  });

  it("honours a configured diff scope", async () => {
    const cwd = makeDir({ "main.tf": TF, "other.tf": TF });
    const inDiff = concern("AVD-AWS-0001", "main.tf", "high");
    const outside = concern("AVD-AWS-0001", "other.tf", "high");
    const ctx = makeCtx(cwd, { scanScope: "diff" });

    const gate = await runGateScan(ctx, fakeScanners([inDiff, outside], new Set(["main.tf"])));

    expect(gate?.map((c) => c.id)).toEqual([inDiff.id]);
  });

  it("annotates suppressed concerns rather than dropping them", async () => {
    // the gate drops suppressed concerns itself; the SARIF still records them.
    const tf = `# arkwarden:ignore:AVD-AWS-0001: accepted risk\n${TF}`;
    const cwd = makeDir({ "main.tf": tf });
    const c = concern("AVD-AWS-0001", "main.tf", "high");

    const gate = await runGateScan(makeCtx(cwd), fakeScanners([c]));

    expect(gate).toHaveLength(1);
    expect(gate?.[0]?.suppression).toBeDefined();
  });

  it("returns undefined for a checkout with no Terraform, without scanning", async () => {
    const cwd = makeDir({ "README.md": "# hi" });
    const scanners = fakeScanners([]);

    expect(await runGateScan(makeCtx(cwd), scanners)).toBeUndefined();
    expect(scanners.runScannersCached).not.toHaveBeenCalled();
  });
});

describe("scanGate: the baseline", () => {
  it("is the scanned directory's, where --write-baseline puts it, with the Action's cwd below the workspace", async () => {
    // concern keys are relative to the scanned directory, and so is the baseline that holds them
    const root = makeDir({ "infra/main.tf": TF });
    const infra = join(root, "infra");
    const c = concern("AVD-AWS-0001", "main.tf", "high");
    writeBaseline(infra, [c], "2026-01-01");
    for (const name of ["GITHUB_BASE_REF", "GITHUB_EVENT_NAME", "GITHUB_EVENT_PATH"]) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv("GITHUB_WORKSPACE", root);

    const result = await scanGate(makeCtx(infra), fakeScanners([c]));

    expect(result?.baseline?.keys).toEqual(new Set([concernKeyOf(c)]));
  });
});

describe("the gate scan's log on a run that counts findings without naming them", () => {
  /** A merge request whose head adds an inline skip and a scanner skip comment over `main`. */
  function mergeRequest(): string {
    const cwd = makeDir({ "main.tf": TF });
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    git("config", "commit.gpgsign", "false");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("checkout", "-q", "-b", "feature");
    writeFileSync(
      join(cwd, "main.tf"),
      `# arkwarden:ignore:AVD-AWS-0001: accepted risk\n# checkov:skip=CKV_AWS_20: fine\n${TF}`,
    );
    git("commit", "-q", "-am", "mr");
    vi.stubEnv("GITLAB_CI", "true");
    vi.stubEnv("CI_PIPELINE_SOURCE", "merge_request_event");
    vi.stubEnv("CI_MERGE_REQUEST_IID", "22");
    vi.stubEnv("CI_MERGE_REQUEST_SOURCE_BRANCH_NAME", "feature");
    vi.stubEnv("CI_MERGE_REQUEST_TARGET_BRANCH_NAME", "main");
    return cwd;
  }
  const logged = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.map((c) => c.map(String).join(" ")).join("\n");

  it("names no rule, file or line of the suppressions the change adds", async () => {
    const cwd = mergeRequest();
    const warning = vi.spyOn(log, "warning");
    const c = concern("AVD-AWS-0001", "main.tf", "high");
    const gate = await runGateScan({ ...makeCtx(cwd), countsOnly: true }, fakeScanners([c]));
    // the gate is the same: the change's own waiver does not apply
    expect(gate?.[0]?.suppression).toBeUndefined();
    const text = logged(warning);
    expect(text).toContain("ignoring an inline suppression this pull request wrote");
    expect(text).toContain("adds 1 scanner skip comment(s)");
    expect(text).not.toContain("AVD-AWS-0001");
    expect(text).not.toContain("main.tf");
  });

  it("names them when the run's log may", async () => {
    const cwd = mergeRequest();
    const warning = vi.spyOn(log, "warning");
    await runGateScan(makeCtx(cwd), fakeScanners([concern("AVD-AWS-0001", "main.tf", "high")]));
    expect(logged(warning)).toContain("main.tf:");
  });
});
