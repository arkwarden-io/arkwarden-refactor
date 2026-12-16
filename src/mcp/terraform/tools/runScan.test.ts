import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BASELINE_FILE } from "#app/brand";
import type { LocalToolContext } from "#app/mcp/localContext";
import { buildConcernResult } from "#app/mcp/terraform/concernResult";
import { recordConcernKeys, scanSessionOf } from "#app/mcp/terraform/scanSession";
import { runScan } from "#app/mcp/terraform/tools/scan";
import {
  runVerifyRemediation,
  type VerifyScanners,
} from "#app/mcp/terraform/tools/verifyRemediation";
import { isUnfingerprintable, proofTreeFingerprint } from "#app/mcp/terraform/treeFingerprint";
import { UNTRUSTED_DATA_NOTICE } from "#app/mcp/untrustedContent";
import {
  buildConcern,
  type Concern,
  concernKeyOf,
  type ExternalFixProof,
  lineageResolver,
  parseToolSelection,
  repoFileReader,
  runScanners,
  type ScannerOutcome,
  type ScanScanners,
  skipped,
} from "#app/scan/index";

const tempDirs: string[] = [];

function makeDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-run-scan-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeCtx(cwd: string, toolState: Record<string, unknown> = {}): LocalToolContext {
  return {
    payload: { cwd, toolsEnabled: parseToolSelection("all") },
    toolState,
    tmpdir: makeDir(),
  } as unknown as LocalToolContext;
}

function concern(
  source: Concern["source"],
  rule: string,
  file: string,
  line: number | null,
  severity: Concern["severity"],
): Concern {
  return buildConcern({
    source,
    rule,
    file,
    line,
    severity,
    category: "security",
    evidence: `${rule} flagged`,
    remediation_hint: null,
  });
}

function ranOutcome(source: Concern["source"], concerns: Concern[]): ScannerOutcome {
  return { source, ran: true, concerns };
}

const TF = 'resource "aws_s3_bucket" "b" {\n  bucket = "x"\n}\n';

describe("runScan (injected scanners)", () => {
  it("aggregates concerns from multiple scanners and writes toolState.lastScanConcerns", async () => {
    const cwd = makeDir({ "main.tf": TF });
    const critical = concern("trivy", "AVD-AWS-0001", "main.tf", 2, "critical");
    const low = concern("tflint", "terraform_unused_declarations", "main.tf", 4, "low");
    const scanners: ScanScanners = {
      runScannersCached: async () => [
        ranOutcome("trivy", [critical]),
        ranOutcome("tflint", [low]),
        skipped("checkov", "checkov not installed"),
      ],
      runScanners,
      changedTerraformFiles: () => null,
    };
    const ctx = makeCtx(cwd);

    const result = await runScan(ctx, {}, scanners);

    expect(result).toMatchObject({
      ok: true,
      scanned_dir: cwd,
      scope: "full",
      grouping: "file",
    });
    expect(result.scanners_ran).toEqual(["trivy", "tflint"]);
    expect(result.scanners_skipped).toEqual([
      { source: "checkov", reason: "checkov not installed" },
    ]);
    expect(result.summary).toEqual({
      total: 2,
      suppressed: 0,
      groups: 1,
      by_severity: { critical: 1, low: 1 },
    });
    expect(result.concerns.map((c) => c.id)).toEqual([critical.id, low.id]);
    expect(result.concerns[0]).toMatchObject({
      severity: "critical",
      source: "trivy",
    });
    expect(ctx.toolState.scanSession?.lastScanConcerns?.map((c) => c.id)).toEqual([
      critical.id,
      low.id,
    ]);
    expect(ctx.toolState.scanSession?.baselineConcernIds).toEqual([critical.id, low.id]);
    expect(ctx.toolState.scanSession?.baselineConcernKeys).toEqual([
      concernKeyOf(critical),
      concernKeyOf(low),
    ]);
  });

  it("records that a full-workspace scan ran, and a diff-scoped one does not", async () => {
    const cwd = makeDir({ "main.tf": TF });
    const scanners = (changed: Set<string> | null): ScanScanners => ({
      runScannersCached: async () => [ranOutcome("trivy", [])],
      runScanners,
      changedTerraformFiles: () => changed,
    });
    const full = makeCtx(cwd);
    await runScan(full, {}, scanners(null));
    expect(full.toolState.scanSession?.fullScanRan).toBe(true);

    const diff = makeCtx(cwd);
    await runScan(diff, { scan_scope: "diff" }, scanners(new Set(["main.tf"])));
    expect(diff.toolState.scanSession?.fullScanRan).toBeUndefined();

    const noScanner = makeCtx(cwd);
    await runScan(
      noScanner,
      {},
      {
        runScannersCached: async () => [skipped("trivy", "trivy not installed")],
        runScanners,
        changedTerraformFiles: () => null,
      },
    );
    expect(noScanner.toolState.scanSession?.fullScanRan).toBeUndefined();
  });

  it("keeps only concerns in changed files when the injected differ scopes a diff scan", async () => {
    const cwd = makeDir({ "main.tf": TF, "other.tf": TF });
    const inChanged = concern("trivy", "AVD-AWS-0001", "main.tf", 2, "high");
    const outsideChanged = concern("trivy", "AVD-AWS-0002", "other.tf", 1, "high");
    const scanners: ScanScanners = {
      runScannersCached: async () => [ranOutcome("trivy", [inChanged, outsideChanged])],
      runScanners,
      changedTerraformFiles: () => new Set(["main.tf"]),
    };
    const ctx = makeCtx(cwd);

    const result = await runScan(ctx, { scan_scope: "diff" }, scanners);

    expect(result.scope).toBe("diff");
    expect(result.summary).toMatchObject({ total: 1, groups: 1 });
    expect(result.concerns.map((c) => c.id)).toEqual([inChanged.id]);
    expect(ctx.toolState.scanSession?.lastScanConcerns?.map((c) => c.id)).toEqual([inChanged.id]);
    expect(ctx.toolState.scanSession?.baselineConcernIds).toEqual([
      inChanged.id,
      outsideChanged.id,
    ]);
  });

  describe("paging the concerns a result carries", () => {
    // 250 distinct findings, one per line, so ids and order are stable
    const many = Array.from({ length: 250 }, (_, i) =>
      concern("trivy", `AVD-AWS-${String(i).padStart(4, "0")}`, "main.tf", i + 1, "medium"),
    );
    const scanners: ScanScanners = {
      runScannersCached: async () => [ranOutcome("trivy", many)],
      runScanners,
      changedTerraformFiles: () => null,
    };

    it("returns a first page, counts every concern, and says how to get the rest", async () => {
      const ctx = makeCtx(makeDir({ "main.tf": TF }));

      const result = await runScan(ctx, {}, scanners);

      expect(result.concerns).toHaveLength(100);
      expect(result.summary).toMatchObject({ total: 250 });
      expect(result.concerns_paging).toMatchObject({
        total: 250,
        returned: 100,
        offset: 0,
        next_offset: 100,
      });
      // the fix loop and verify see everything, not just the page
      expect(ctx.toolState.scanSession?.lastScanConcerns).toHaveLength(250);
      // every concern is still reachable by id through the groups
      expect(result.groups.flatMap((g) => g.concern_ids)).toHaveLength(250);
    });

    it("returns the next page at concerns_offset, and the last one ends the paging", async () => {
      const first = await runScan(makeCtx(makeDir({ "main.tf": TF })), {}, scanners);
      const second = await runScan(
        makeCtx(makeDir({ "main.tf": TF })),
        { concerns_offset: 100 },
        scanners,
      );
      const last = await runScan(
        makeCtx(makeDir({ "main.tf": TF })),
        { concerns_offset: 200 },
        scanners,
      );

      expect(second.concerns[0]?.id).not.toBe(first.concerns[0]?.id);
      expect(second.concerns_paging?.next_offset).toBe(200);
      expect(last.concerns).toHaveLength(50);
      expect(last.concerns_paging?.next_offset).toBeNull();
    });

    it("max_concerns 0 returns all of them, with no paging block", async () => {
      const result = await runScan(
        makeCtx(makeDir({ "main.tf": TF })),
        { max_concerns: 0 },
        scanners,
      );

      expect(result.concerns).toHaveLength(250);
      expect(result.concerns_paging).toBeUndefined();
    });
  });

  it("carries the shared untrusted-data notice, like every concern-producing tool", async () => {
    // LLM01. `evidence`/`remediation_hint`/`code_snippet` are third-party
    // scanner text over source authored by the party under examination. This
    // result has the same shape as `ingest_external_findings`, which has
    // carried the notice since it shipped — the asymmetry was the defect.
    const cwd = makeDir({ "main.tf": TF });
    const scanners: ScanScanners = {
      runScannersCached: async () => [
        ranOutcome("trivy", [concern("trivy", "AVD-AWS-0001", "main.tf", 2, "high")]),
      ],
      runScanners,
      changedTerraformFiles: () => null,
    };

    const result = await runScan(makeCtx(cwd), {}, scanners);

    expect(result.untrusted_data).toBe(UNTRUSTED_DATA_NOTICE);
  });
});

describe("runVerifyRemediation: a rule fixed on some resources of a file", () => {
  // AWSGoat (sandbox case-67): four security groups open egress to 0.0.0.0/0
  // under one rule in one file; the fix restricted two. Keyed on (scanner,
  // rule, file) alone, verify reported 0 of them resolved.
  const sg = (name: string, cidr: string) =>
    `resource "aws_security_group" "${name}" {\n  egress {\n    cidr_blocks = ["${cidr}"]\n  }\n}\n`;
  const open = (names: string[]) => names.map((n) => sg(n, "0.0.0.0/0")).join("");
  const egress = (line: number) => concern("trivy", "AWS-0104", "main.tf", line, "critical");

  async function scanThenFix(after: string, rescan: Concern[]) {
    const cwd = makeDir({ "main.tf": open(["a", "b", "c", "d"]) });
    const before = [egress(3), egress(8), egress(13), egress(18)];
    const ctx = makeCtx(cwd);
    await runScan(
      ctx,
      {},
      {
        runScannersCached: async () => [ranOutcome("trivy", before)],
        runScanners,
        changedTerraformFiles: () => null,
      },
    );
    writeFileSync(join(cwd, "main.tf"), after);
    const result = await runVerifyRemediation(
      ctx,
      { concern_ids: before.map((c) => c.id) },
      { runScanners: async () => [ranOutcome("trivy", rescan)] },
    );
    return { before, result };
  }

  it("counts the resources the fix closed, not the rule", async () => {
    const after = sg("a", "10.0.0.0/16") + sg("b", "10.0.0.0/16") + open(["c", "d"]);
    const { before, result } = await scanThenFix(after, [egress(13), egress(18)]);
    expect(result).toMatchObject({
      verified: false,
      resolved: [before[0]?.id, before[1]?.id],
      remaining: [before[2]?.id, before[3]?.id],
      has_regressions: false,
    });
  });

  it("does not count a resource that was renamed, even if the rule left it", async () => {
    const after = sg("a2", "0.0.0.0/0") + open(["b", "c", "d"]);
    const { result } = await scanThenFix(after, [egress(3), egress(8), egress(13), egress(18)]);
    expect(result).toMatchObject({ resolved: [], remaining_count: 4 });
  });

  it("does not count a fix that moved the defect onto a new resource", async () => {
    const after = sg("a", "10.0.0.0/16") + open(["b", "c", "d"]) + open(["e"]);
    const { result } = await scanThenFix(after, [egress(8), egress(13), egress(18), egress(23)]);
    expect(result).toMatchObject({ resolved: [], remaining_count: 4 });
  });

  it("does not move an id onto the resource a re-scan reports at its line", async () => {
    // ids are line-pinned: five lines added inside `a` put a's finding at line
    // 8, the id `b` was first reported under. Fixing `a` alone must not verify b.
    const pad = (name: string, cidr: string) =>
      sg(name, cidr).replace("{\n", `{\n${"  # note\n".repeat(5)}`);
    const cwd = makeDir({ "main.tf": open(["a", "b"]) });
    const before = [egress(3), egress(8)];
    const ctx = makeCtx(cwd);
    const scanOf = (concerns: Concern[]): ScanScanners => ({
      runScannersCached: async () => [ranOutcome("trivy", concerns)],
      runScanners,
      changedTerraformFiles: () => null,
    });
    await runScan(ctx, {}, scanOf(before));
    writeFileSync(join(cwd, "main.tf"), pad("a", "0.0.0.0/0") + open(["b"]));
    await runScan(ctx, {}, scanOf([egress(8), egress(13)]));
    writeFileSync(join(cwd, "main.tf"), pad("a", "10.0.0.0/16") + open(["b"]));

    const result = await runVerifyRemediation(
      ctx,
      { concern_ids: before.map((c) => c.id) },
      { runScanners: async () => [ranOutcome("trivy", [egress(13)])] },
    );

    expect(result).toMatchObject({
      verified: false,
      resolved: [before[0]?.id],
      remaining: [before[1]?.id],
    });
  });

  it("does not place findings from a file whose lines may describe another commit", async () => {
    // the findings file was produced where `b` came first; on today's tree its
    // line 3 is inside `a`. Fixing `a` must not verify the finding that was b's.
    const cwd = makeDir({ "main.tf": sg("a", "10.0.0.0/16") + open(["b"]) });
    const reported = [egress(3), egress(8)];
    const ctx = makeCtx(cwd);
    buildConcernResult(ctx, reported, {
      cwd,
      minRank: 0,
      grouping: "file",
      autonomyThreshold: "high",
    });

    const result = await runVerifyRemediation(
      ctx,
      { concern_ids: reported.map((c) => c.id) },
      { runScanners: async () => [ranOutcome("trivy", [egress(8)])] },
    );

    expect(result).toMatchObject({ resolved: [], remaining_count: 2 });
  });
});

describe("runVerifyRemediation (injected scanners)", () => {
  const original = concern("trivy", "AVD-AWS-0001", "main.tf", 2, "critical");
  const stillPresent = concern("tflint", "terraform_unused_declarations", "main.tf", 4, "low");

  it("maps requested ids through lastScanConcerns and partitions resolved vs remaining when the re-scan returns a subset", async () => {
    const cwd = makeDir({ "main.tf": TF });
    const shifted = concern("tflint", "terraform_unused_declarations", "main.tf", 9, "low");
    const scanners: VerifyScanners = {
      runScanners: async () => [ranOutcome("tflint", [shifted])],
    };
    const ctx = makeCtx(cwd, {
      scanSession: {
        lastScanConcerns: [original, stillPresent],
        baselineConcernKeys: [concernKeyOf(original), concernKeyOf(stillPresent)],
      },
    });

    const result = await runVerifyRemediation(
      ctx,
      { concern_ids: [original.id, stillPresent.id] },
      scanners,
    );

    expect(result).toMatchObject({
      ok: true,
      verified: false,
      resolved_count: 1,
      remaining_count: 1,
      resolved: [original.id],
      remaining: [stillPresent.id],
      has_regressions: false,
      regressions: [],
      scanners_ran: ["tflint"],
    });
    expect(result.regressions_note).toBeUndefined();
  });

  it("keys the FIRST scan's ids after a re-scan replaced lastScanConcerns — no line-shifted finding reads as fixed", async () => {
    // a live run: scan, fix one finding (adding lines), re-scan, then verify
    // the ids from the first scan. The unfixed finding moved from line 5 to
    // 11, so its id changed; matched by id it looked resolved (29/33 claimed
    // where the re-scan still showed 18).
    const cwd = makeDir({ "main.tf": TF });
    const fixed = concern("trivy", "AVD-AWS-0001", "main.tf", 2, "critical");
    const unfixed = concern("checkov", "CKV_AWS_18", "main.tf", 5, "high");
    const unfixedShifted = concern("checkov", "CKV_AWS_18", "main.tf", 11, "high");
    let pass = 0;
    const scanners: ScanScanners = {
      runScannersCached: async () =>
        pass++ === 0
          ? [ranOutcome("trivy", [fixed]), ranOutcome("checkov", [unfixed])]
          : [ranOutcome("checkov", [unfixedShifted])],
      runScanners,
      changedTerraformFiles: () => null,
    };
    const ctx = makeCtx(cwd);
    await runScan(ctx, {}, scanners);
    await runScan(ctx, {}, scanners);

    const result = await runVerifyRemediation(
      ctx,
      { concern_ids: [fixed.id, unfixed.id] },
      { runScanners: async () => [ranOutcome("checkov", [unfixedShifted])] },
    );

    expect(unfixedShifted.id).not.toBe(unfixed.id);
    expect(result).toMatchObject({
      verified: false,
      resolved: [fixed.id],
      remaining: [unfixed.id],
      has_regressions: false,
    });
  });
  it("keys ids from a findings file too — a line-shifted finding is not fixed", async () => {
    // read_findings (and the external sources) build their groups without
    // terraform_scan; their ids must key the same way, or verify falls back to
    // exact ids and calls every finding the fix moved down the file resolved.
    const cwd = makeDir({ "main.tf": TF });
    const fixed = concern("trivy", "AVD-AWS-0001", "main.tf", 2, "critical");
    const unfixed = concern("checkov", "CKV_AWS_18", "main.tf", 5, "high");
    const unfixedShifted = concern("checkov", "CKV_AWS_18", "main.tf", 11, "high");
    const ctx = makeCtx(cwd);
    buildConcernResult(ctx, [fixed, unfixed], {
      cwd,
      minRank: 0,
      grouping: "file",
      autonomyThreshold: "high",
    });

    const result = await runVerifyRemediation(
      ctx,
      { concern_ids: [fixed.id, unfixed.id] },
      { runScanners: async () => [ranOutcome("checkov", [unfixedShifted])] },
    );

    expect(result).toMatchObject({ resolved: [fixed.id], remaining: [unfixed.id] });
  });

  it("verifies a clean re-scan and reports a new concern as a regression", async () => {
    const cwd = makeDir({ "main.tf": TF });
    const introduced = concern("trivy", "AVD-AWS-0099", "main.tf", 7, "high");
    const scanners: VerifyScanners = {
      runScanners: async () => [ranOutcome("trivy", [introduced])],
    };
    const ctx = makeCtx(cwd, {
      scanSession: {
        lastScanConcerns: [original, stillPresent],
        baselineConcernKeys: [concernKeyOf(original), concernKeyOf(stillPresent)],
      },
    });

    const result = await runVerifyRemediation(
      ctx,
      { concern_ids: [original.id, stillPresent.id] },
      scanners,
    );

    expect(result).toMatchObject({
      verified: true,
      resolved_count: 2,
      remaining_count: 0,
      has_regressions: true,
      regressions: [introduced.id],
      confidence: "low",
    });
  });
});

describe("runScan — reintroduced findings", () => {
  it("names a concern the baseline's resolved ledger recorded as fixed, and puts its group first among equals", async () => {
    const back = concern("trivy", "AVD-AWS-0088", "main.tf", 2, "high");
    const other = concern("trivy", "AVD-AWS-0001", "other.tf", 2, "high");
    const cwd = makeDir({ "main.tf": TF, "other.tf": TF });
    // the baseline keys a finding on its rule, file and enclosing resource, read from the tree
    writeFileSync(
      join(cwd, BASELINE_FILE),
      JSON.stringify({
        version: 2,
        keys: [],
        resolved: [{ key: lineageResolver(repoFileReader(cwd))(back), resolved_at: "2026-08-01" }],
      }),
    );
    const scanners: ScanScanners = {
      runScannersCached: async () => [ranOutcome("trivy", [other, back])],
      runScanners,
      changedTerraformFiles: () => null,
    };

    const result = await runScan(makeCtx(cwd), {}, scanners);

    expect(result.reintroduced).toEqual([
      {
        concern_id: back.id,
        rule_id: back.rule_id,
        location: back.location,
        resolved_at: "2026-08-01",
      },
    ]);
    expect(result.groups.map((g) => [g.file, g.priority])).toEqual([
      ["main.tf", "reintroduced"],
      ["other.tf", "new"],
    ]);
  });
});

describe("runVerifyRemediation: a finding is not resolved when its scanner did not look", () => {
  async function verifyWith(rescan: ScannerOutcome[]) {
    const cwd = makeDir({ "main.tf": TF });
    const before = concern("trivy", "AVD-AWS-0001", "main.tf", 2, "critical");
    const ctx = makeCtx(cwd);
    await runScan(
      ctx,
      {},
      {
        runScannersCached: async () => [ranOutcome("trivy", [before])],
        runScanners,
        changedTerraformFiles: () => null,
      },
    );
    const result = await runVerifyRemediation(
      ctx,
      { concern_ids: [before.id] },
      { runScanners: async () => rescan },
    );
    return { before, result, ctx };
  }

  it("reports the finding as resolved when trivy ran and no longer reports it", async () => {
    const { before, result } = await verifyWith([ranOutcome("trivy", [])]);
    expect(result).toMatchObject({ verified: true, resolved: [before.id], unverifiable_count: 0 });
  });

  it("reports it unverifiable, not resolved, when trivy did not run on the re-scan", async () => {
    const { before, result } = await verifyWith([
      skipped("trivy", "trivy exited 1 without a report"),
    ]);
    expect(result).toMatchObject({
      verified: false,
      resolved: [],
      resolved_count: 0,
      remaining: [],
      unverifiable_count: 1,
    });
    expect(result.unverifiable).toEqual([
      { concern_id: before.id, source: "trivy", reason: "trivy exited 1 without a report" },
    ]);
  });

  it("does not capture a proven fix for a finding it could not verify", async () => {
    const { ctx } = await verifyWith([skipped("trivy", "trivy not installed")]);
    expect(
      (ctx.toolState as { scanSession?: { provenFixCaptures?: unknown[] } }).scanSession
        ?.provenFixCaptures ?? [],
    ).toEqual([]);
  });

  it("reports a validate finding unverifiable when a root could not be validated", async () => {
    const cwd = makeDir({ "main.tf": TF });
    const before = concern("terraform-validate", "invalid_reference", "main.tf", 2, "high");
    const ctx = makeCtx(cwd);
    await runScan(
      ctx,
      {},
      {
        runScannersCached: async () => [ranOutcome("terraform-validate", [before])],
        runScanners,
        changedTerraformFiles: () => null,
      },
    );
    const result = await runVerifyRemediation(
      ctx,
      { concern_ids: [before.id] },
      { runScanners: async () => [{ ...ranOutcome("terraform-validate", []), unvalidated: 1 }] },
    );
    expect(result).toMatchObject({ verified: false, resolved: [], unverifiable_count: 1 });
  });
});

describe("runVerifyRemediation: the proof of an ingested cloud finding", () => {
  // A Prowler finding is a `reviewer` concern, which no re-scan ever reports, so
  // on its own it would read as resolved the moment it was asked about. The
  // crosswalk's static rules are what can be checked: they fired on the resource
  // before the fix, and must not fire on it after.
  const TWO =
    'resource "aws_s3_bucket" "a" {\n  bucket = "a"\n}\n\nresource "aws_s3_bucket" "b" {\n  bucket = "b"\n}\n';
  // `a` is on line 1, `b` on line 5
  const ckv = (line: number) => concern("checkov", "CKV_AWS_19", "main.tf", line, "high");
  const RULES = ["checkov:CKV_AWS_19", "trivy:AVD-AWS-0088"];

  async function ingestedThenFixed(opts: {
    baseline: Concern[];
    rescan: ScannerOutcome[];
    scan?: boolean;
    /** the file the scan and the fix see */
    tf?: string;
    /** the resource the fix edits */
    address?: string;
    /** edits made between the pre-fix scan and the re-scan */
    afterScan?: (cwd: string) => void;
    proof?: ExternalFixProof;
    /** sees the options the verifier scans with */
    onScan?: (scanOptions: Parameters<VerifyScanners["runScanners"]>[1]) => void;
  }) {
    const cwd = makeDir({ "main.tf": opts.tf ?? TWO });
    const ctx = makeCtx(cwd);
    const live = concern("reviewer", "aws-s3_bucket_default_encryption", "main.tf", 1, "high");
    if (opts.scan !== false) {
      await runScan(
        ctx,
        {},
        {
          runScannersCached: async () => [ranOutcome("checkov", opts.baseline)],
          runScanners,
          changedTerraformFiles: () => null,
        },
      );
    }
    const session = scanSessionOf(ctx.toolState as never);
    recordConcernKeys(session, [live]);
    session.externalFixProofs = new Map([
      [
        live.id,
        opts.proof ?? {
          kind: "plan_and_static_rule",
          rules: RULES,
          file: "main.tf",
          address: opts.address ?? "aws_s3_bucket.a",
        },
      ],
    ]);
    opts.afterScan?.(cwd);
    const result = await runVerifyRemediation(
      ctx,
      { concern_ids: [live.id] },
      {
        runScanners: async (_cwd, scanOptions) => {
          opts.onScan?.(scanOptions);
          return opts.rescan;
        },
      },
    );
    return { live, result };
  }

  const clean = [ranOutcome("checkov", []), ranOutcome("trivy", [])];

  it("is cleared when the rule fired on the resource before the fix and does not fire after", async () => {
    const { live, result } = await ingestedThenFixed({ baseline: [ckv(1)], rescan: clean });
    expect(result).toMatchObject({ verified: true, resolved: [live.id], remaining: [] });
    expect(result.static_proof).toEqual([
      {
        concern_id: live.id,
        file: "main.tf",
        address: "aws_s3_bucket.a",
        verdict: "cleared",
        rules: [
          { rule: "checkov:CKV_AWS_19", status: "cleared" },
          { rule: "trivy:AVD-AWS-0088", status: "not_flagged_before" },
        ],
      },
    ]);
  });

  it("keeps a finding open while its rule still fires on its resource", async () => {
    const { live, result } = await ingestedThenFixed({
      baseline: [ckv(1)],
      rescan: [ranOutcome("checkov", [ckv(2)]), ranOutcome("trivy", [])],
    });
    expect(result).toMatchObject({ verified: false, resolved: [], remaining: [live.id] });
    expect(result.static_proof?.[0]?.verdict).toBe("still_firing");
  });

  it("keeps it open when the rule fires where the scanner cannot say which resource", async () => {
    const { live, result } = await ingestedThenFixed({
      baseline: [ckv(1)],
      rescan: [ranOutcome("checkov", [ckv(99)]), ranOutcome("trivy", [])],
    });
    expect(result).toMatchObject({ resolved: [], remaining: [live.id] });
  });

  it("does not let a fix on one bucket clear the finding on another in the same file", async () => {
    // the rule fires on both buckets; the finding is on `b`, and the fix was made to
    // `a` only: the rule still fires on `b`, so `b`'s finding is not cleared
    const { live, result } = await ingestedThenFixed({
      address: "aws_s3_bucket.b",
      baseline: [ckv(1), ckv(5)],
      rescan: [ranOutcome("checkov", [ckv(5)]), ranOutcome("trivy", [])],
    });
    expect(result).toMatchObject({ verified: false, resolved: [], remaining: [live.id] });
    expect(result.static_proof?.[0]).toMatchObject({
      address: "aws_s3_bucket.b",
      verdict: "still_firing",
    });
  });

  it("clears a bucket whose rule is gone even though it still fires on the other", async () => {
    // the fix to `a` is real; the rule still firing on `b` is `b`'s own finding
    const { live, result } = await ingestedThenFixed({
      address: "aws_s3_bucket.a",
      baseline: [ckv(1), ckv(5)],
      rescan: [ranOutcome("checkov", [ckv(5)]), ranOutcome("trivy", [])],
    });
    expect(result).toMatchObject({ verified: true, resolved: [live.id], remaining: [] });
    expect(result.static_proof?.[0]?.rules[0]).toEqual({
      rule: "checkov:CKV_AWS_19",
      status: "cleared",
    });
  });

  it("does not take a rule that fired only on another resource as proof for this one", async () => {
    const { live, result } = await ingestedThenFixed({
      address: "aws_s3_bucket.a",
      baseline: [ckv(5)],
      rescan: clean,
    });
    expect(result).toMatchObject({ verified: false, resolved: [], unproven_count: 1 });
    expect(result.unproven?.[0]?.concern_id).toBe(live.id);
    expect(result.static_proof?.[0]?.rules[0]?.status).toBe("not_flagged_before");
  });

  it("reports a skip comment added on the resource as suppressed, not cleared", async () => {
    const { live, result } = await ingestedThenFixed({
      baseline: [ckv(1)],
      afterScan: (cwd) =>
        writeFileSync(
          join(cwd, "main.tf"),
          TWO.replace('bucket = "a"', 'bucket = "a" # checkov:skip=CKV_AWS_19: not for now'),
        ),
      rescan: clean,
    });
    expect(result).toMatchObject({ verified: false, resolved: [], remaining: [live.id] });
    expect(result.static_proof?.[0]).toMatchObject({ verdict: "suppressed" });
    expect(result.static_proof?.[0]?.rules[0]?.status).toBe("suppressed");
  });

  it("does not take a skip comment on the other bucket for this one's", async () => {
    const { live, result } = await ingestedThenFixed({
      baseline: [ckv(1)],
      afterScan: (cwd) =>
        writeFileSync(
          join(cwd, "main.tf"),
          TWO.replace('bucket = "b"', 'bucket = "b" # checkov:skip=CKV_AWS_19: b only'),
        ),
      rescan: clean,
    });
    expect(result).toMatchObject({ verified: true, resolved: [live.id] });
  });

  it("does not call a finding cleared when its resource was deleted", async () => {
    const { live, result } = await ingestedThenFixed({
      baseline: [ckv(1)],
      afterScan: (cwd) =>
        writeFileSync(join(cwd, "main.tf"), 'resource "aws_s3_bucket" "b" {\n  bucket = "b"\n}\n'),
      rescan: clean,
    });
    expect(result).toMatchObject({ verified: false, resolved: [], unproven_count: 1 });
    expect(result.unproven?.[0]?.concern_id).toBe(live.id);
    expect(result.static_proof?.[0]).toMatchObject({ verdict: "unproven" });
    expect(result.static_proof?.[0]?.rules[0]?.status).toBe("not_placed");
  });

  it("does not call a finding cleared when its rule moved to a resource it did not fire on", async () => {
    // fired on `a`; now silent on `a` and firing on `b`, which it never did before
    const { result } = await ingestedThenFixed({
      baseline: [ckv(1)],
      rescan: [ranOutcome("checkov", [ckv(5)]), ranOutcome("trivy", [])],
    });
    expect(result).toMatchObject({ verified: false, resolved: [], unproven_count: 1 });
    expect(result.static_proof?.[0]?.rules[0]?.status).toBe("not_placed");
  });

  describe("a skip that silences the rule is never a fix", () => {
    const trivyRule = (line: number) => concern("trivy", "AVD-AWS-0088", "main.tf", line, "high");
    const onlyTrivy: ExternalFixProof = {
      kind: "plan_and_static_rule",
      rules: ["trivy:AVD-AWS-0088"],
      file: "main.tf",
      address: "aws_s3_bucket.a",
    };
    const onlyCheckov: ExternalFixProof = {
      kind: "plan_and_static_rule",
      rules: ["checkov:CKV_AWS_19"],
      file: "main.tf",
      address: "aws_s3_bucket.a",
    };

    async function suppressedBy(opts: {
      files?: Record<string, string>;
      tf?: string;
      proof?: ExternalFixProof;
      baseline?: Concern[];
    }) {
      return ingestedThenFixed({
        baseline: opts.baseline ?? [trivyRule(1)],
        proof: opts.proof ?? onlyTrivy,
        afterScan: (cwd) => {
          if (opts.tf !== undefined) writeFileSync(join(cwd, "main.tf"), opts.tf);
          for (const [name, body] of Object.entries(opts.files ?? {}))
            writeFileSync(join(cwd, name), body);
        },
        rescan: clean,
      });
    }
    const expectSuppressed = (
      r: Awaited<ReturnType<typeof suppressedBy>>,
      status = "suppressed",
    ) => {
      expect(r.result).toMatchObject({ verified: false, resolved: [], remaining: [r.live.id] });
      expect(r.result.static_proof?.[0]).toMatchObject({ verdict: "suppressed" });
      expect(r.result.static_proof?.[0]?.rules[0]?.status).toBe(status);
    };

    it.each([
      ["a tfsec skip by long id", "# tfsec:ignore:aws-s3-enable-bucket-encryption"],
      ["a tfsec skip by AVD id", "# tfsec:ignore:AVD-AWS-0088"],
      ["a trivy skip by long id", "# trivy:ignore:aws-s3-enable-bucket-encryption"],
      ["a trivy skip by the short id", "# trivy:ignore:AWS-0088"],
      ["a // comment skip", "// trivy:ignore:AVD-AWS-0088"],
    ])("catches %s", async (_name, comment) => {
      expectSuppressed(
        await suppressedBy({ tf: TWO.replace('bucket = "a"', `bucket = "a" ${comment}`) }),
      );
    });

    it("catches a tfsec skip on the line above the resource", async () => {
      expectSuppressed(
        await suppressedBy({ tf: `#tfsec:ignore:aws-s3-enable-bucket-encryption\n${TWO}` }),
      );
    });

    it.each([
      [".trivyignore", "# accepted\nAVD-AWS-0088 exp:2030-01-01\n"],
      [".trivyignore", "aws-s3-enable-bucket-encryption\n"],
      [".trivyignore.yaml", "misconfigurations:\n  - id: AVD-AWS-0088\n    statement: accepted\n"],
    ])("catches an entry in %s", async (name, body) => {
      expectSuppressed(await suppressedBy({ files: { [name]: body } }));
    });

    it("catches a skip-check in a Checkov config", async () => {
      expectSuppressed(
        await suppressedBy({
          baseline: [ckv(1)],
          proof: onlyCheckov,
          files: { ".checkov.yaml": "framework:\n  - terraform\nskip-check:\n  - CKV_AWS_19\n" },
        }),
      );
      expectSuppressed(
        await suppressedBy({
          baseline: [ckv(1)],
          proof: onlyCheckov,
          files: { ".checkov.yml": "skip-check: CKV_AWS_20,CKV_AWS_*\n" },
        }),
      );
    });

    it("cannot tell when a Checkov config does not parse, and says so", async () => {
      const r = await suppressedBy({
        baseline: [ckv(1)],
        proof: onlyCheckov,
        files: { ".checkov.yaml": "skip-check: [CKV_AWS_19\n  - oops: : :" },
      });
      expect(r.result).toMatchObject({ verified: false, resolved: [], unproven_count: 1 });
      expect(r.result.static_proof?.[0]).toMatchObject({ verdict: "unproven" });
      expect(r.result.static_proof?.[0]?.rules[0]?.status).toBe("skip_unreadable");
    });

    describe("a skip file that cannot be read safely is never read as no skip", () => {
      const unreadableOutcome = async (afterScan: (cwd: string) => void) => {
        const r = await ingestedThenFixed({
          baseline: [trivyRule(1)],
          proof: onlyTrivy,
          afterScan,
          rescan: clean,
        });
        expect(r.result).toMatchObject({ verified: false, resolved: [], unproven_count: 1 });
        expect(r.result.static_proof?.[0]).toMatchObject({ verdict: "unproven" });
        expect(r.result.static_proof?.[0]?.rules[0]?.status).toBe("skip_unreadable");
      };

      it("a directory named like the ignore file", async () => {
        await unreadableOutcome((cwd) => mkdirSync(join(cwd, ".trivyignore")));
      });

      it("a symlink to a device that never ends, without reading it", async () => {
        await unreadableOutcome((cwd) => symlinkSync("/dev/zero", join(cwd, ".trivyignore")));
      });

      it("a symlink to a file, which the scanner would follow and we do not", async () => {
        await unreadableOutcome((cwd) => {
          writeFileSync(join(cwd, "real-ignore"), "AVD-AWS-0088\n");
          symlinkSync("real-ignore", join(cwd, ".trivyignore"));
        });
      });

      it("a file over the byte cap", async () => {
        await unreadableOutcome((cwd) =>
          writeFileSync(join(cwd, ".trivyignore"), `${"# pad\n".repeat(400_000)}AVD-AWS-0088\n`),
        );
      });

      it("a Checkov config that is a directory", async () => {
        const r = await ingestedThenFixed({
          baseline: [ckv(1)],
          proof: onlyCheckov,
          afterScan: (cwd) => mkdirSync(join(cwd, ".checkov.yaml")),
          rescan: clean,
        });
        expect(r.result.static_proof?.[0]?.rules[0]?.status).toBe("skip_unreadable");
      });

      it("still reads a missing ignore file as no skip", async () => {
        const r = await ingestedThenFixed({
          baseline: [trivyRule(1)],
          proof: onlyTrivy,
          rescan: clean,
        });
        expect(r.result.static_proof?.[0]?.rules[0]?.status).toBe("cleared");
      });
    });

    describe("the scanner's own report of what a skip silenced", () => {
      // checkov names a skipped check however the skip was written, including one the static
      // reading of comments and config files cannot see (a module's, or one from a source it
      // does not know), so the report is read first and the static reading stays a second layer
      const reported = (skips: NonNullable<ScannerOutcome["skips"]>) => [
        { ...ranOutcome("checkov", []), skips },
        ranOutcome("trivy", []),
      ];

      it("is suppressed, not cleared, when checkov reports the rule skipped on the resource", async () => {
        const r = await ingestedThenFixed({
          baseline: [ckv(1)],
          proof: onlyCheckov,
          rescan: reported({ read: true, suppressed: [ckv(1)], failing: [] }),
        });
        expect(r.result).toMatchObject({ verified: false, resolved: [], remaining: [r.live.id] });
        expect(r.result.static_proof?.[0]).toMatchObject({ verdict: "suppressed" });
        expect(r.result.static_proof?.[0]?.rules[0]?.status).toBe("suppressed");
      });

      it("is suppressed when the skip is reported where it cannot be placed on a resource", async () => {
        const r = await ingestedThenFixed({
          baseline: [ckv(1)],
          proof: onlyCheckov,
          rescan: reported({ read: true, suppressed: [ckv(99)], failing: [] }),
        });
        expect(r.result.static_proof?.[0]?.rules[0]?.status).toBe("suppressed");
        expect(r.result).toMatchObject({ verified: false, remaining: [r.live.id] });
      });

      it("does not take a skip on the other bucket for this one's", async () => {
        const r = await ingestedThenFixed({
          baseline: [ckv(1)],
          proof: onlyCheckov,
          rescan: reported({ read: true, suppressed: [ckv(5)], failing: [] }),
        });
        expect(r.result).toMatchObject({ verified: true, resolved: [r.live.id] });
        expect(r.result.static_proof?.[0]?.verdict).toBe("cleared");
      });

      it("does not take a skip of the same rule in another file for this one's", async () => {
        const elsewhere = concern("checkov", "CKV_AWS_19", "other.tf", 1, "high");
        const r = await ingestedThenFixed({
          baseline: [ckv(1)],
          proof: onlyCheckov,
          rescan: reported({ read: true, suppressed: [elsewhere], failing: [] }),
        });
        expect(r.result).toMatchObject({ verified: true, resolved: [r.live.id] });
      });

      it("does not take a skip of another rule for this one's", async () => {
        const other = concern("checkov", "CKV_AWS_145", "main.tf", 1, "high");
        const r = await ingestedThenFixed({
          baseline: [ckv(1)],
          proof: onlyCheckov,
          rescan: reported({ read: true, suppressed: [other], failing: [] }),
        });
        expect(r.result).toMatchObject({ verified: true, resolved: [r.live.id] });
      });

      it("clears the finding when checkov reports no skip at all", async () => {
        const r = await ingestedThenFixed({
          baseline: [ckv(1)],
          proof: onlyCheckov,
          rescan: reported({ read: true, suppressed: [], failing: [] }),
        });
        expect(r.result).toMatchObject({ verified: true, resolved: [r.live.id] });
      });

      it("is still firing when the skip run fails the rule on the resource the plain run left quiet", async () => {
        // `--check` on the command line overrides what the config leaves out of the plain run
        const r = await ingestedThenFixed({
          baseline: [ckv(1)],
          proof: onlyCheckov,
          rescan: reported({ read: true, suppressed: [], failing: [ckv(1)] }),
        });
        expect(r.result).toMatchObject({ verified: false, resolved: [], remaining: [r.live.id] });
        expect(r.result.static_proof?.[0]).toMatchObject({ verdict: "still_firing" });
        expect(r.result.static_proof?.[0]?.rules[0]?.status).toBe("still_firing");
      });

      it("does not take the skip run's failure on the other bucket for this one's", async () => {
        const r = await ingestedThenFixed({
          baseline: [ckv(1)],
          proof: onlyCheckov,
          rescan: reported({ read: true, suppressed: [], failing: [ckv(5)] }),
        });
        expect(r.result).toMatchObject({ verified: true, resolved: [r.live.id] });
      });

      it("is not cleared by a checkov config that skips a path or holds a baseline", async () => {
        for (const config of ["skip-path:\n  - main.tf\n", "baseline: .checkov.baseline\n"]) {
          const r = await ingestedThenFixed({
            baseline: [ckv(1)],
            proof: onlyCheckov,
            afterScan: (cwd) => writeFileSync(join(cwd, ".checkov.yaml"), config),
            rescan: reported({ read: true, suppressed: [], failing: [] }),
          });
          expect(r.result).toMatchObject({ verified: false, resolved: [] });
          expect(r.result.static_proof?.[0]?.rules[0]?.status).toBe("suppressed");
        }
      });

      it("is not cleared when it asked checkov and checkov could not say", async () => {
        const r = await ingestedThenFixed({
          baseline: [ckv(1)],
          proof: onlyCheckov,
          rescan: reported({ read: false, reason: "checkov exited 2 without a report" }),
        });
        expect(r.result).toMatchObject({ verified: false, resolved: [], unproven_count: 1 });
        expect(r.result.static_proof?.[0]).toMatchObject({ verdict: "unproven" });
        expect(r.result.static_proof?.[0]?.rules[0]?.status).toBe("skip_unreadable");
        expect(r.result.unproven?.[0]?.reason).toMatch(/skip file or report/);
      });

      it("still reads a skip comment when checkov reports none", async () => {
        const r = await ingestedThenFixed({
          baseline: [ckv(1)],
          proof: onlyCheckov,
          afterScan: (cwd) =>
            writeFileSync(
              join(cwd, "main.tf"),
              TWO.replace('bucket = "a"', 'bucket = "a" # checkov:skip=CKV_AWS_19: not for now'),
            ),
          rescan: reported({ read: true, suppressed: [], failing: [] }),
        });
        expect(r.result.static_proof?.[0]?.rules[0]?.status).toBe("suppressed");
      });

      it("asks the scan for the checkov rules the proofs read, and only those", async () => {
        let asked: unknown;
        await ingestedThenFixed({
          baseline: [ckv(1)],
          rescan: clean,
          onScan: (o) => {
            asked = o?.checkovSkipRules;
          },
        });
        expect(asked).toEqual(["CKV_AWS_19"]);
        await ingestedThenFixed({
          baseline: [ckv(1)],
          proof: onlyTrivy,
          rescan: clean,
          onScan: (o) => {
            asked = o?.checkovSkipRules;
          },
        });
        expect(asked).toEqual([]);
      });
    });

    it("is not suppressed by an ignore file that names other rules, nor another scanner's", async () => {
      const r = await suppressedBy({
        files: {
          ".trivyignore": "AVD-AWS-0001\n",
          ".checkov.yaml": "skip-check:\n  - CKV_AWS_19\n",
        },
      });
      expect(r.result).toMatchObject({ verified: true, resolved: [r.live.id] });
      expect(r.result.static_proof?.[0]?.verdict).toBe("cleared");
    });
  });

  it("does not call a finding resolved when its rule never fired here", async () => {
    const { live, result } = await ingestedThenFixed({ baseline: [], rescan: clean });
    expect(result).toMatchObject({
      verified: false,
      resolved: [],
      remaining: [],
      unproven_count: 1,
    });
    expect(result.unproven).toEqual([
      { concern_id: live.id, reason: expect.stringMatching(/plan is the only proof/) },
    ]);
    expect(result.static_proof?.[0]).toMatchObject({ verdict: "unproven" });
    expect(result.static_proof?.[0]?.rules.every((r) => r.status === "not_flagged_before")).toBe(
      true,
    );
  });

  it("does not call the finding resolved when the scanner behind its rule did not run", async () => {
    const { live, result } = await ingestedThenFixed({
      baseline: [ckv(1)],
      rescan: [skipped("checkov", "checkov not installed"), ranOutcome("trivy", [])],
    });
    expect(result).toMatchObject({ verified: false, resolved: [], unverifiable_count: 1 });
    expect(result.unverifiable?.[0]).toMatchObject({ concern_id: live.id, source: "checkov" });
    expect(result.static_proof?.[0]?.verdict).toBe("unverifiable");
  });

  it("says there is no baseline rather than guessing when no scan came first", async () => {
    const { result } = await ingestedThenFixed({ baseline: [], scan: false, rescan: clean });
    expect(result.static_proof?.[0]?.rules.map((r) => r.status)).toEqual([
      "no_baseline",
      "no_baseline",
    ]);
    expect(result).toMatchObject({ verified: false, resolved: [], unproven_count: 1 });
  });

  it("is not verified when no static rule reads the setting: the plan is all there is", async () => {
    const { live, result } = await ingestedThenFixed({
      baseline: [],
      rescan: clean,
      proof: { kind: "plan_only", rules: [], file: null, address: null },
    });
    expect(result).toMatchObject({ verified: false, resolved: [], unproven_count: 1 });
    expect(result.unproven?.[0]?.concern_id).toBe(live.id);
    expect(result.static_proof).toBeUndefined();
  });

  it("adds nothing for a finding the engine recorded no proof for", async () => {
    const cwd = makeDir({ "main.tf": TF });
    const ctx = makeCtx(cwd);
    const live = concern("reviewer", "aws-iam_root_mfa_enabled", "main.tf", 1, "high");
    recordConcernKeys(scanSessionOf(ctx.toolState as never), [live]);
    const result = await runVerifyRemediation(
      ctx,
      { concern_ids: [live.id] },
      {
        runScanners: async () => [ranOutcome("checkov", [])],
      },
    );
    expect(result.static_proof).toBeUndefined();
    expect(result.unproven_count).toBe(0);
  });
});

describe("runVerifyRemediation: the result a push or PR is judged on", () => {
  const sg = (cidr: string) =>
    `resource "aws_security_group" "a" {\n  egress {\n    cidr_blocks = ["${cidr}"]\n  }\n}\n`;
  const egress = concern("trivy", "AWS-0104", "main.tf", 3, "critical");

  async function scanThenVerify(rescan: Concern[]) {
    const cwd = makeDir({ "main.tf": sg("0.0.0.0/0") });
    const ctx = makeCtx(cwd);
    await runScan(
      ctx,
      {},
      {
        runScannersCached: async () => [ranOutcome("trivy", [egress])],
        runScanners,
        changedTerraformFiles: () => null,
      },
    );
    writeFileSync(join(cwd, "main.tf"), sg("10.0.0.0/16"));
    await runVerifyRemediation(
      ctx,
      { concern_ids: [egress.id, "an-id-no-scan-reported"] },
      { runScanners: async () => [ranOutcome("trivy", rescan)] },
    );
    return { cwd, session: scanSessionOf(ctx.toolState) };
  }

  it("records what the re-scan cleared, bound to the tree it read", async () => {
    const { cwd, session } = await scanThenVerify([]);
    expect(session.remediationVerification).toMatchObject({
      known_ids: [egress.id],
      remaining: [],
      unverifiable: [],
      regressions: [],
      tree_fingerprint: proofTreeFingerprint(cwd),
    });
    expect(session.remediationVerification?.resolved).toContain(egress.id);
    // an edit afterwards leaves the recorded fingerprint behind
    writeFileSync(join(cwd, "main.tf"), sg("10.1.0.0/16"));
    expect(proofTreeFingerprint(cwd)).not.toBe(session.remediationVerification?.tree_fingerprint);
  });

  it("binds no result to a tree that was edited while the re-scan ran", async () => {
    // the re-scan reads the tree for seconds and a parallel tool call edits it meanwhile: a
    // fingerprint taken only afterwards would name an edit the scanners never saw
    const cwd = makeDir({ "main.tf": sg("0.0.0.0/0") });
    const ctx = makeCtx(cwd);
    await runScan(
      ctx,
      {},
      {
        runScannersCached: async () => [ranOutcome("trivy", [egress])],
        runScanners,
        changedTerraformFiles: () => null,
      },
    );
    writeFileSync(join(cwd, "main.tf"), sg("10.0.0.0/16"));
    await runVerifyRemediation(
      ctx,
      { concern_ids: [egress.id] },
      {
        runScanners: async () => {
          writeFileSync(join(cwd, "main.tf"), sg("0.0.0.0/0"));
          return [ranOutcome("trivy", [])];
        },
      },
    );
    const recorded = scanSessionOf(ctx.toolState).remediationVerification;
    expect(isUnfingerprintable(recorded?.tree_fingerprint)).toBe(true);
  });

  it("records every concern of the run's scans the re-scan saw still firing, requested or not", async () => {
    const cwd = makeDir({ "main.tf": sg("0.0.0.0/0"), "vars.tf": 'variable "x" {}\n' });
    const ctx = makeCtx(cwd);
    const other = concern("tflint", "terraform_documented_variables", "vars.tf", 1, "low");
    await runScan(
      ctx,
      {},
      {
        runScannersCached: async () => [
          ranOutcome("trivy", [egress]),
          ranOutcome("tflint", [other]),
        ],
        runScanners,
        changedTerraformFiles: () => null,
      },
    );
    writeFileSync(join(cwd, "main.tf"), sg("10.0.0.0/16"));
    await runVerifyRemediation(
      ctx,
      { concern_ids: [egress.id] },
      { runScanners: async () => [ranOutcome("tflint", [other])] },
    );
    const recorded = scanSessionOf(ctx.toolState).remediationVerification;
    expect(recorded?.firing_ids).toEqual([other.id]);
    expect(recorded?.resolved).toEqual([egress.id]);
  });

  it("tells apart two concerns of one rule in one file: only the one still firing is recorded as firing", async () => {
    const two = (aOpen: boolean, bOpen: boolean) =>
      [
        'resource "aws_security_group" "a" {',
        `  cidr = "${aOpen ? "0.0.0.0/0" : "10.0.0.0/16"}"`,
        "}",
        'resource "aws_security_group" "b" {',
        `  cidr = "${bOpen ? "0.0.0.0/0" : "10.0.0.0/16"}"`,
        "}",
        "",
      ].join("\n");
    const cwd = makeDir({ "main.tf": two(true, true) });
    const ctx = makeCtx(cwd);
    const onA = concern("trivy", "AWS-0104", "main.tf", 2, "critical");
    const onB = concern("trivy", "AWS-0104", "main.tf", 5, "critical");
    await runScan(
      ctx,
      {},
      {
        runScannersCached: async () => [ranOutcome("trivy", [onA, onB])],
        runScanners,
        changedTerraformFiles: () => null,
      },
    );
    // a is fixed, b is not: the rule still fires in the file, on b alone
    writeFileSync(join(cwd, "main.tf"), two(false, true));
    await runVerifyRemediation(
      ctx,
      { concern_ids: [] },
      { runScanners: async () => [ranOutcome("trivy", [onB])] },
    );
    expect(scanSessionOf(ctx.toolState).remediationVerification?.firing_ids).toEqual([onB.id]);
  });

  it("with two concerns on one rule and one resource, one fixed, proves neither present, so the gate does not exempt the fix", async () => {
    const body = (aOpen: boolean, bOpen: boolean) =>
      [
        'resource "aws_security_group" "a" {',
        `  cidr_a = "${aOpen ? "0.0.0.0/0" : "10.0.0.0/16"}"`,
        `  cidr_b = "${bOpen ? "0.0.0.0/0" : "10.0.0.0/16"}"`,
        "}",
        "",
      ].join("\n");
    const cwd = makeDir({ "main.tf": body(true, true) });
    const ctx = makeCtx(cwd);
    const onA = concern("trivy", "AWS-0104", "main.tf", 2, "critical");
    const onB = concern("trivy", "AWS-0104", "main.tf", 3, "critical");
    await runScan(
      ctx,
      {},
      {
        runScannersCached: async () => [ranOutcome("trivy", [onA, onB])],
        runScanners,
        changedTerraformFiles: () => null,
      },
    );
    // a is fixed, b is not: one hit remains on the shared resource, which cannot say which concern it is
    writeFileSync(join(cwd, "main.tf"), body(false, true));
    await runVerifyRemediation(
      ctx,
      { concern_ids: [] },
      { runScanners: async () => [ranOutcome("trivy", [onB])] },
    );
    expect(scanSessionOf(ctx.toolState).remediationVerification?.firing_ids).toEqual([]);
  });

  it("with no resource recorded and the key shared, proves none of the concerns present, even on a matching line", async () => {
    const cwd = makeDir({ "main.tf": "# nothing here\n" });
    const ctx = makeCtx(cwd);
    const onA = concern("trivy", "AWS-0104", "main.tf", 2, "critical");
    const onB = concern("trivy", "AWS-0104", "main.tf", 5, "critical");
    // an ingested source places no resource, so only the key and the line identify a concern
    recordConcernKeys(scanSessionOf(ctx.toolState as never), [onA, onB]);
    // A was fixed, which moved B up onto the line A had: B is firing, A is not, and a line match
    // alone would call A firing (and B not)
    const movedOntoA = concern("trivy", "AWS-0104", "main.tf", 2, "critical");
    await runVerifyRemediation(
      ctx,
      { concern_ids: [onA.id] },
      { runScanners: async () => [ranOutcome("trivy", [movedOntoA])] },
    );
    expect(scanSessionOf(ctx.toolState).remediationVerification?.firing_ids).toEqual([]);
  });

  it("with no resource recorded, a concern alone in its key is firing only on the line it was reported on", async () => {
    const cwd = makeDir({ "main.tf": "# nothing here\n" });
    const ctx = makeCtx(cwd);
    const only = concern("trivy", "AWS-0104", "main.tf", 2, "critical");
    recordConcernKeys(scanSessionOf(ctx.toolState as never), [only]);
    const run = async (line: number) => {
      await runVerifyRemediation(
        ctx,
        { concern_ids: [] },
        {
          runScanners: async () => [
            ranOutcome("trivy", [concern("trivy", "AWS-0104", "main.tf", line, "critical")]),
          ],
        },
      );
      return scanSessionOf(ctx.toolState).remediationVerification?.firing_ids;
    };
    expect(await run(2)).toEqual([only.id]);
    // the line shifted: not proven present
    expect(await run(4)).toEqual([]);
  });

  it("records a concern that is still firing as remaining", async () => {
    const { session } = await scanThenVerify([egress]);
    expect(session.remediationVerification?.remaining).toEqual([egress.id]);
  });

  it("records a concern the fix introduced as a regression", async () => {
    const introduced = concern("trivy", "AWS-9999", "main.tf", 1, "high");
    const { session } = await scanThenVerify([introduced]);
    expect(session.remediationVerification?.regressions).toEqual([introduced.id]);
  });
});
