import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalToolContext } from "#app/mcp/localContext";

const secretScan = vi.hoisted(() => ({
  scanAddedSecrets: vi.fn(async () => ({ ran: false, reason: "not under test", concerns: [] })),
}));
vi.mock("#app/mcp/terraform/secretScan", () => secretScan);

import { runGateScan, type ScanScanners } from "#app/mcp/terraform/gateScan";
import { captureGateScan } from "#app/mcp/terraform/gateScanSession";
import { parseNamingPolicy } from "#app/mcp/terraform/namingPolicy";
import { scanNative } from "#app/mcp/terraform/nativeScan";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { runScan } from "#app/mcp/terraform/tools/scan";
import { buildConcern, type Concern, type ScannerOutcome } from "#app/mcp/terraform/types";
import type { ToolState } from "#app/toolState";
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
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeCtx(cwd: string, payload: Record<string, unknown> = {}): LocalToolContext {
  return {
    payload: { cwd, toolsEnabled: parseToolSelection("all"), ...payload },
    toolState: {},
    tmpdir: makeDir(),
  } as unknown as LocalToolContext;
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

  it("scans with the same options as a default terraform_scan, so the agent hits the cache", async () => {
    const cwd = makeDir({ "main.tf": TF });
    const ctx = makeCtx(cwd, { repeatedLiteralThreshold: 4 });
    const gateScanners = fakeScanners([]);
    const agentScanners = fakeScanners([]);

    await runGateScan(ctx, gateScanners);
    await runScan(ctx, {}, agentScanners);

    // compared as JSON because that is what the cache keys on — the selection
    // carries an `enabled` closure whose identity differs per resolve.
    expect(JSON.stringify(gateScanners.runScannersCached.mock.calls[0])).toBe(
      JSON.stringify(agentScanners.runScannersCached.mock.calls[0]),
    );
  });
});

describe("captureGateScan", () => {
  it("leaves gateConcerns unset when the scan throws, and does not throw", async () => {
    // the run must continue with the outputs unset ("not scanned", never a pass).
    const ctx = makeCtx(makeDir({ "main.tf": TF }));
    const throwing: ScanScanners = {
      runScannersCached: async () => {
        throw new Error("scanner crashed");
      },
      changedTerraformFiles: () => null,
    };
    await expect(captureGateScan(ctx, throwing)).resolves.toBeUndefined();
    expect(scanSessionOf(ctx.toolState as ToolState).gateConcerns).toBeUndefined();
  });

  it("records a crashed scan as inconclusive, so it can never read as a pass or as not evaluated", async () => {
    const ctx = makeCtx(makeDir({ "main.tf": TF }));
    const throwing: ScanScanners = {
      runScannersCached: async () => {
        throw new Error("scanner crashed");
      },
      changedTerraformFiles: () => null,
    };
    await captureGateScan(ctx, throwing);
    const session = scanSessionOf(ctx.toolState as ToolState);
    expect(session.gateInconclusive).toEqual([expect.stringContaining("scanner crashed")]);
    expect(session.gateInconclusive?.[0]).toContain("findings scan failed");
    expect(session.gateVerdict).toBeUndefined();
  });

  it("resolves the baseline together with the scan, before the agent runs", async () => {
    const cwd = makeDir({
      "main.tf": TF,
      ".arkwarden.baseline.json": JSON.stringify({ version: 1, keys: ["k1"] }),
    });
    vi.stubEnv("GITHUB_WORKSPACE", cwd);
    vi.stubEnv("GITHUB_BASE_REF", "");
    const ctx = makeCtx(cwd);
    await captureGateScan(ctx, fakeScanners([]));
    expect(scanSessionOf(ctx.toolState as ToolState).gateBaseline?.keys).toEqual(new Set(["k1"]));
    vi.unstubAllEnvs();
  });
});

describe("captureGateScan — gate settings that could not be read from a reviewed state", () => {
  it("is inconclusive-bound when the run checks out a PR's code but names no base, because the head's gate keys were dropped for the defaults", async () => {
    vi.stubEnv("GITHUB_BASE_REF", "");
    vi.stubEnv("GITHUB_EVENT_NAME", "workflow_run");
    vi.stubEnv("GITHUB_EVENT_PATH", "");
    const ctx = makeCtx(makeDir({ "main.tf": TF }));
    await captureGateScan(ctx, fakeScanners([]));
    vi.unstubAllEnvs();
    const { gaps } = scanSessionOf(ctx.toolState as ToolState).gateCoverage ?? { gaps: [] };
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toContain("names no base branch");
  });

  it("records no such gap on a run that is not a PR's", async () => {
    vi.stubEnv("GITHUB_BASE_REF", "");
    vi.stubEnv("GITHUB_EVENT_NAME", "push");
    const ctx = makeCtx(makeDir({ "main.tf": TF }));
    await captureGateScan(ctx, fakeScanners([]));
    vi.unstubAllEnvs();
    expect(scanSessionOf(ctx.toolState as ToolState).gateCoverage).toEqual({ gaps: [] });
  });
});

describe("captureGateScan — what the scan could not look at", () => {
  const outcomesOf = (outcomes: ScannerOutcome[]): ScanScanners => ({
    runScannersCached: async () => outcomes,
    changedTerraformFiles: () => null,
  });

  it("records no gaps when every enabled scanner ran", async () => {
    const ctx = makeCtx(makeDir({ "main.tf": TF }));
    await captureGateScan(ctx, outcomesOf([{ source: "trivy", ran: true, concerns: [] }]));
    expect(scanSessionOf(ctx.toolState as ToolState).gateCoverage).toEqual({ gaps: [] });
  });

  it("records a scanner that did not run, so a zero count is not read as clean", async () => {
    const ctx = makeCtx(makeDir({ "main.tf": TF }));
    await captureGateScan(
      ctx,
      outcomesOf([
        {
          source: "trivy",
          ran: false,
          skipped_reason: "trivy exited 1 without a report",
          concerns: [],
        },
        { source: "checkov", ran: true, concerns: [] },
      ]),
    );
    const session = scanSessionOf(ctx.toolState as ToolState);
    expect(session.gateConcerns).toEqual([]);
    expect(session.gateCoverage?.gaps).toEqual([
      "trivy did not run: trivy exited 1 without a report",
    ]);
  });

  it("does not count a scanner the run turned off as a gap", async () => {
    const ctx = makeCtx(makeDir({ "main.tf": TF }));
    await captureGateScan(
      ctx,
      outcomesOf([
        { source: "tflint", ran: false, disabled: true, skipped_reason: "disabled", concerns: [] },
      ]),
    );
    expect(scanSessionOf(ctx.toolState as ToolState).gateCoverage?.gaps).toEqual([]);
  });

  it("records validate roots that could not be parsed", async () => {
    const ctx = makeCtx(makeDir({ "main.tf": TF }));
    await captureGateScan(
      ctx,
      outcomesOf([{ source: "terraform-validate", ran: true, unvalidated: 1, concerns: [] }]),
    );
    expect(scanSessionOf(ctx.toolState as ToolState).gateCoverage?.gaps).toEqual([
      "terraform-validate could not validate 1 root module(s)",
    ]);
  });
});

describe("runScanDelta — the PR's base scanned beside its head", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();

  /** a repo whose base commit has one bucket; HEAD adds a second and moves the first down. */
  function prRepo(): { cwd: string; baseSha: string; headSha: string } {
    const cwd = makeDir({ "infra/main.tf": BUCKET("logs") });
    git(cwd, "init", "-q", "-b", "main");
    git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "add", ".");
    git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base");
    const baseSha = git(cwd, "rev-parse", "HEAD");
    writeFileSync(join(cwd, "infra/main.tf"), `# header\n\n${BUCKET("audit")}${BUCKET("logs")}`);
    git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "head");
    return { cwd, baseSha, headSha: git(cwd, "rev-parse", "HEAD") };
  }

  const BUCKET = (name: string) =>
    `resource "aws_s3_bucket" "${name}" {\n  bucket = "${name}"\n}\n`;

  /** scanners that flag every bucket they find, at the line it is declared on. */
  function bucketScanner(): ScanScanners {
    return {
      runScannersCached: async (cwd: string) => {
        const concerns: Concern[] = [];
        const src = readFileSync(join(cwd, "infra/main.tf"), "utf-8").split("\n");
        src.forEach((text, i) => {
          if (text.startsWith('resource "aws_s3_bucket"')) {
            concerns.push(
              buildConcern({
                source: "trivy",
                rule: "AVD-AWS-0088",
                file: "infra/main.tf",
                line: i + 1,
                severity: "high",
                category: "security",
                evidence: "no encryption",
                remediation_hint: null,
              }),
            );
          }
        });
        return [{ source: "trivy" as const, ran: true, concerns }];
      },
      changedTerraformFiles: () => null,
    };
  }

  it("introduces only the new bucket; the shifted one is unchanged", async () => {
    const { cwd, baseSha, headSha } = prRepo();
    const ctx = makeCtx(cwd);
    await captureGateScan(ctx, bucketScanner(), { baseSha, headSha });

    const delta = scanSessionOf(ctx.toolState as ToolState).gateDelta;
    expect(delta?.baseSha).toBe(baseSha);
    expect(delta?.headSha).toBe(headSha);
    expect(delta?.introduced.map((f) => f.address)).toEqual(["aws_s3_bucket.audit"]);
    expect(delta?.unchanged.map((f) => f.address)).toEqual(["aws_s3_bucket.logs"]);
    expect(delta?.resolved).toEqual([]);
    // the worktree is gone again
    expect(git(cwd, "worktree", "list").split("\n")).toHaveLength(1);
    expect(scanSessionOf(ctx.toolState as ToolState).gateConcerns).toHaveLength(2);
  });

  describe("an inline suppression directive written by the pull request itself", () => {
    const DIRECTIVE = "# arkwarden:ignore:AVD-AWS-0088: accepted risk\n";

    function repoWith(baseTf: string, headTf: string) {
      const cwd = makeDir({ "infra/main.tf": baseTf });
      git(cwd, "init", "-q", "-b", "main");
      git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "add", ".");
      git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base");
      const baseSha = git(cwd, "rev-parse", "HEAD");
      writeFileSync(join(cwd, "infra/main.tf"), headTf);
      git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "head");
      return { cwd, baseSha, headSha: git(cwd, "rev-parse", "HEAD") };
    }

    it("does not silence the finding it introduces, and says the gate is inconclusive", async () => {
      const { cwd, baseSha, headSha } = repoWith(
        BUCKET("logs"),
        `${DIRECTIVE}${BUCKET("audit")}${BUCKET("logs")}`,
      );
      const ctx = makeCtx(cwd);
      await captureGateScan(ctx, bucketScanner(), { baseSha, headSha });

      const session = scanSessionOf(ctx.toolState as ToolState);
      expect(session.gateDelta?.introduced.map((f) => f.address)).toEqual(["aws_s3_bucket.audit"]);
      expect(session.gateConcerns?.filter((c) => !c.suppression)).toHaveLength(2);
      expect(session.gateCoverage?.gaps.join("\n")).toMatch(/adds 1 inline suppression/);
    });

    it("still honours a directive the base already carries", async () => {
      const { cwd, baseSha, headSha } = repoWith(
        `${DIRECTIVE}${BUCKET("logs")}`,
        `${DIRECTIVE}${BUCKET("logs")}${BUCKET("audit")}`,
      );
      const ctx = makeCtx(cwd);
      await captureGateScan(ctx, bucketScanner(), { baseSha, headSha });

      const session = scanSessionOf(ctx.toolState as ToolState);
      expect(session.gateDelta?.introduced.map((f) => f.address)).toEqual(["aws_s3_bucket.audit"]);
      expect(
        session.gateConcerns?.filter((c) => c.suppression).map((c) => c.location.line),
      ).toEqual([2]);
      expect(session.gateCoverage?.gaps.join("\n")).not.toMatch(/inline suppression/);
    });
  });

  it("hands the supplied plan to the base scan as well, so a name the PR did not touch is not its own", async () => {
    // the base already has `logs`, whose name a variable builds; the PR adds `audit`. The plan
    // creates both with a name Azure refuses. Only `audit` is the PR's: `logs` reads as unchanged
    // because the base scan, given the same plan, finds it there too.
    const STORAGE = (label: string) =>
      `resource "azurerm_storage_account" "${label}" {\n  location = "uksouth"\n  name     = "st\${var.env}"\n}\n`;
    const cwd = makeDir({ "infra/main.tf": STORAGE("logs") });
    git(cwd, "init", "-q", "-b", "main");
    git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "add", ".");
    git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base");
    const baseSha = git(cwd, "rev-parse", "HEAD");
    writeFileSync(join(cwd, "infra/main.tf"), `${STORAGE("audit")}${STORAGE("logs")}`);
    git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "head");
    const headSha = git(cwd, "rev-parse", "HEAD");

    const created = (label: string) => ({
      address: `azurerm_storage_account.${label}`,
      mode: "managed",
      type: "azurerm_storage_account",
      name: label,
      change: {
        actions: ["create"],
        before: null,
        after: { name: `st-${label}-Prod`, location: "uksouth" },
        after_unknown: {},
      },
    });
    const planPath = join(makeDir(), "plan.json");
    writeFileSync(
      planPath,
      JSON.stringify({
        format_version: "1.2",
        resource_changes: [created("audit"), created("logs")],
      }),
    );
    vi.stubEnv("ARKWARDEN_PLAN_JSON_PATH", planPath);
    const seen = new Map<string, unknown>();
    const scanners: ScanScanners = {
      changedTerraformFiles: () => null,
      runScannersCached: async (dir, opts) => {
        seen.set(dir, opts?.plan);
        return [scanNative(dir, { naming: opts?.naming, plan: opts?.plan })];
      },
    };
    const ctx = makeCtx(cwd, { naming: parseNamingPolicy("{}").policy });
    await captureGateScan(ctx, scanners, { baseSha, headSha });

    expect(seen.size).toBe(2);
    expect([...seen.values()].every((plan) => plan !== undefined)).toBe(true);
    const delta = scanSessionOf(ctx.toolState as ToolState).gateDelta;
    const named = (list: { concern: Concern; address: string | null }[] = []) =>
      list.filter((f) => f.concern.rule_id === "arkwarden:name-invalid").map((f) => f.address);
    expect(named(delta?.introduced)).toEqual(["azurerm_storage_account.audit"]);
    expect(named(delta?.unchanged)).toEqual(["azurerm_storage_account.logs"]);
  });

  it("judges a JSON-syntax finding on a review, and keeps the fix loop's .tf scope otherwise", async () => {
    const { cwd, baseSha } = prRepo();
    writeFileSync(join(cwd, "infra/s3.tf.json"), '{"resource":{}}\n');
    git(cwd, "add", ".");
    git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "json");
    const jsonHead = git(cwd, "rev-parse", "HEAD");
    const scanners = bucketScanner();
    const withJson: ScanScanners = {
      ...scanners,
      runScannersCached: async (dir: string, opts) => {
        const [trivy] = await scanners.runScannersCached(dir, opts);
        const json = existsSync(join(dir, "infra/s3.tf.json"))
          ? [
              buildConcern({
                source: "trivy",
                rule: "AVD-AWS-0092",
                file: "infra/s3.tf.json",
                line: 1,
                severity: "high",
                category: "security",
                evidence: "public acl",
                remediation_hint: null,
              }),
            ]
          : [];
        return [
          { source: "trivy" as const, ran: true, concerns: [...(trivy?.concerns ?? []), ...json] },
        ];
      },
    };

    const review = makeCtx(cwd);
    await captureGateScan(review, withJson, { baseSha, headSha: jsonHead });
    const delta = scanSessionOf(review.toolState as ToolState).gateDelta;
    expect(delta?.introduced.map((f) => f.concern.location.file)).toContain("infra/s3.tf.json");

    const plain = makeCtx(cwd);
    await captureGateScan(plain, withJson);
    const files = scanSessionOf(plain.toolState as ToolState).gateConcerns?.map(
      (c) => c.location.file,
    );
    expect(files).not.toContain("infra/s3.tf.json");
  });

  it("computes no delta when a scanner ran on the head but not the base, or the reverse", async () => {
    // Trivy dying on the head but not the base would turn every one of its
    // findings into "resolved"; the reverse would call them all introduced.
    for (const [headRan, baseRan] of [
      [false, true],
      [true, false],
    ] as const) {
      const { cwd, baseSha, headSha } = prRepo();
      const ctx = makeCtx(cwd);
      const inner = bucketScanner();
      const uneven: ScanScanners = {
        ...inner,
        runScannersCached: async (dir, opts) => {
          const isBase = dir.includes("scan-delta-base-");
          if (isBase ? baseRan : headRan) return inner.runScannersCached(dir, opts);
          return [
            { source: "trivy" as const, ran: false, skipped_reason: "timed out", concerns: [] },
          ];
        },
      };
      await captureGateScan(ctx, uneven, { baseSha, headSha });
      const session = scanSessionOf(ctx.toolState as ToolState);
      expect(session.gateDelta).toBeUndefined();
      expect(session.gateCoverage?.gaps.join(";")).toContain("different scanners");
    }
  });

  it("falls back to no delta when the base commit is not in the clone", async () => {
    const { cwd, headSha } = prRepo();
    const ctx = makeCtx(cwd);
    await captureGateScan(ctx, bucketScanner(), { baseSha: "f".repeat(40), headSha });
    const session = scanSessionOf(ctx.toolState as ToolState);
    expect(session.gateDelta).toBeUndefined();
    expect(session.gateConcerns).toHaveLength(2);
  });

  it("fetches the base into a depth-1 clone and still computes the delta", async () => {
    const { cwd: origin, baseSha, headSha } = prRepo();
    git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    const cwd = makeDir();
    git(cwd, "clone", "-q", "--depth=1", `file://${origin}`, ".");
    expect(git(cwd, "rev-parse", "--is-shallow-repository")).toBe("true");

    const ctx = makeCtx(cwd);
    await captureGateScan(ctx, bucketScanner(), { baseSha, headSha });

    const delta = scanSessionOf(ctx.toolState as ToolState).gateDelta;
    expect(delta?.baseSha).toBe(baseSha);
    expect(delta?.introduced.map((f) => f.address)).toEqual(["aws_s3_bucket.audit"]);
    expect(git(cwd, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("keeps the gate when the base scan throws", async () => {
    const { cwd, baseSha, headSha } = prRepo();
    const ctx = makeCtx(cwd);
    const head = bucketScanner();
    const flaky: ScanScanners = {
      ...head,
      runScannersCached: async (dir, opts) => {
        if (dir.includes("scan-delta-base-")) throw new Error("trivy crashed");
        return head.runScannersCached(dir, opts);
      },
    };
    await captureGateScan(ctx, flaky, { baseSha, headSha });
    const session = scanSessionOf(ctx.toolState as ToolState);
    expect(session.gateDelta).toBeUndefined();
    expect(session.gateConcerns).toHaveLength(2);
  });

  it("removes the init artefacts it left in the checkout, and only those", async () => {
    // a dirty tree blocks checkout_pr, so the agent's first step would fail.
    const { cwd, baseSha, headSha } = prRepo();
    mkdirSync(join(cwd, "keep"));
    writeFileSync(join(cwd, "keep/.terraform.lock.hcl"), "# the author's own\n");
    const head = bucketScanner();
    const initing: ScanScanners = {
      ...head,
      runScannersCached: async (dir, opts) => {
        mkdirSync(join(dir, "infra/.terraform/providers"), { recursive: true });
        writeFileSync(join(dir, "infra/.terraform.lock.hcl"), "# init\n");
        return head.runScannersCached(dir, opts);
      },
    };
    await captureGateScan(makeCtx(cwd), initing, { baseSha, headSha });
    expect(git(cwd, "status", "--porcelain", "--untracked-files=all")).toBe(
      "?? keep/.terraform.lock.hcl",
    );
  });

  it("restores a committed lock file init changed, and leaves one the author changed", async () => {
    // init adds the runner's platform hash to a lock file made on a Mac
    const { cwd, baseSha } = prRepo();
    writeFileSync(join(cwd, "infra/.terraform.lock.hcl"), "# darwin_arm64\n");
    mkdirSync(join(cwd, "other"));
    writeFileSync(join(cwd, "other/.terraform.lock.hcl"), "# committed\n");
    git(cwd, "add", ".");
    git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "locks");
    writeFileSync(join(cwd, "other/.terraform.lock.hcl"), "# the author's edit\n");
    const head = bucketScanner();
    const initing: ScanScanners = {
      ...head,
      runScannersCached: async (dir, opts) => {
        writeFileSync(join(dir, "infra/.terraform.lock.hcl"), "# darwin_arm64\n# linux_amd64\n");
        return head.runScannersCached(dir, opts);
      },
    };
    await captureGateScan(makeCtx(cwd), initing, {
      baseSha,
      headSha: git(cwd, "rev-parse", "HEAD"),
    });
    // git's checkout may write CRLF on Windows
    expect(readFileSync(join(cwd, "infra/.terraform.lock.hcl"), "utf-8").trimEnd()).toBe(
      "# darwin_arm64",
    );
    expect(git(cwd, "status", "--porcelain")).toBe("M other/.terraform.lock.hcl");
  });

  it("scans the base and the head together, over only the roots the change reaches", async () => {
    const ROOT = 'provider "aws" {\n  region = "eu-west-1"\n}\n';
    const cwd = makeDir({
      "envs/a/main.tf": `${ROOT}module "m" {\n  source = "../../modules/m"\n}\n`,
      "envs/b/main.tf": ROOT,
      "modules/m/main.tf": "locals {}\n",
    });
    git(cwd, "init", "-q", "-b", "main");
    git(cwd, "add", ".");
    git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base");
    const baseSha = git(cwd, "rev-parse", "HEAD");
    writeFileSync(join(cwd, "modules/m/main.tf"), "locals {\n  x = 1\n}\n");
    git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "head");

    const scopes: unknown[] = [];
    let release: () => void = () => {};
    const bothStarted = new Promise<void>((resolve) => {
      release = resolve;
    });
    const scanners: ScanScanners = {
      runScannersCached: async (_dir, opts) => {
        scopes.push(opts?.scope);
        // the first scan returns only once the second has started
        if (scopes.length === 2) release();
        await bothStarted;
        return [{ source: "trivy" as const, ran: true, concerns: [] }];
      },
      changedTerraformFiles: () => null,
    };
    const ctx = makeCtx(cwd);
    await captureGateScan(ctx, scanners, { baseSha, headSha: git(cwd, "rev-parse", "HEAD") });

    expect(scopes).toEqual([
      ["envs/a", "modules/m"],
      ["envs/a", "modules/m"],
    ]);
    expect(scanSessionOf(ctx.toolState as ToolState).gateDelta?.introduced).toEqual([]);
  });

  it("adds the secrets the PR's commits add, in any file, when betterleaks is enabled", async () => {
    const { cwd, baseSha, headSha } = prRepo();
    const secret = buildConcern({
      source: "betterleaks",
      rule: "aws-access-token",
      file: "app/config.env",
      line: 2,
      severity: "critical",
      category: "security",
      evidence: "AWS access key: a secret is added (value redacted)",
      remediation_hint: null,
    });
    secretScan.scanAddedSecrets.mockResolvedValueOnce({ ran: true, concerns: [secret] } as never);
    const ctx = makeCtx(cwd, { toolsEnabled: parseToolSelection("+betterleaks") });
    await captureGateScan(ctx, bucketScanner(), { baseSha, headSha });

    const session = scanSessionOf(ctx.toolState as ToolState);
    expect(secretScan.scanAddedSecrets).toHaveBeenCalledWith(cwd, baseSha, ctx.tmpdir);
    expect(session.gateDelta?.introduced.map((f) => f.concern.rule_id)).toContain(
      "betterleaks:aws-access-token",
    );
    expect(session.gateConcerns?.map((c) => c.location.file)).toContain("app/config.env");
  });

  it("does not run betterleaks unless tools_enabled names it", async () => {
    const { cwd, baseSha, headSha } = prRepo();
    const ctx = makeCtx(cwd, { toolsEnabled: undefined });
    await captureGateScan(ctx, bucketScanner(), { baseSha, headSha });
    expect(secretScan.scanAddedSecrets).not.toHaveBeenCalled();
  });

  it("scans the base only for a review", async () => {
    const { cwd } = prRepo();
    const ctx = makeCtx(cwd);
    const scanners = bucketScanner();
    const spy = vi.spyOn(scanners, "runScannersCached");
    await captureGateScan(ctx, scanners);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(scanSessionOf(ctx.toolState as ToolState).gateDelta).toBeUndefined();
  });
});
