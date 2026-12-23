import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalToolContext } from "#app/mcp/localContext";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { type InfracostRunners, runInfracostDiff } from "#app/mcp/terraform/tools/infracostDiff";
import { type PlanRunners, runPlan } from "#app/mcp/terraform/tools/plan";
import { runValidate, type ValidateScanners } from "#app/mcp/terraform/tools/validate";
import {
  buildConcern,
  type Concern,
  markTreeUntrusted,
  type PlanSummary,
  parseToolSelection,
  parseToolsNetwork,
  resetTreeTrust,
  type ScannerOutcome,
} from "#app/scan/index";

// These suites prove the terraform tool orchestration is testable through the
// injected runner/scanner seams alone — no `node:child_process` mock, no
// `#app/mcp/shared` mock. They drive the extracted `runX` functions directly.

const tempDirs: string[] = [];

function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-run-tools-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function makeCtx(toolState: Record<string, unknown> = {}): LocalToolContext {
  return {
    payload: { cwd: makeTmp(), toolsEnabled: parseToolSelection("all") },
    toolState,
    tmpdir: makeTmp(),
  } as unknown as LocalToolContext;
}

function fmtConcern(file: string): Concern {
  return buildConcern({
    source: "terraform-fmt",
    rule: "unformatted",
    file,
    line: null,
    severity: "low",
    category: "style",
    evidence: "file is not terraform-fmt clean",
    remediation_hint: null,
  });
}

function ran(source: Concern["source"], concerns: Concern[]): ScannerOutcome {
  return { source, ran: true, concerns };
}

describe("runValidate (injected scanners)", () => {
  it("passes a clean workspace and reports the checks that ran", async () => {
    const scanners: ValidateScanners = {
      scanFmt: async () => ran("terraform-fmt", []),
      scanValidate: async () => ({
        source: "terraform-validate",
        ran: true,
        concerns: [],
      }),
      scanTflint: async () => ran("tflint", []),
      collectProviderRequirements: () => [],
      initFailures: () => [],
      checkArgumentsAgainstSchema: () => ({
        checked: true,
        unknown_arguments: [],
      }),
    };

    const result = await runValidate(makeCtx(), scanners);

    expect(result).toMatchObject({
      ok: true,
      passed: true,
      validate_incomplete: false,
      schema_checked: true,
      unknown_arguments: [],
    });
    expect(result.checks_ran).toEqual(["terraform-fmt", "terraform-validate", "tflint"]);
    expect(result.preexisting_fmt_drift).toEqual([]);
  });

  it("never passes when validate was not run on an untrusted tree, and says so", async () => {
    const reason =
      "not run: `terraform validate` executes provider plugins from the checked-out code, which is untrusted (pull request #7 comes from a fork). Only static scanners ran; this is neither a pass nor a failure.";
    const scanners: ValidateScanners = {
      scanFmt: async () => ran("terraform-fmt", []),
      scanValidate: async () => ({
        source: "terraform-validate",
        ran: false,
        skipped_reason: reason,
        concerns: [],
        unvalidated: 1,
      }),
      scanTflint: async () => ran("tflint", []),
      collectProviderRequirements: () => [],
      initFailures: () => [],
      checkArgumentsAgainstSchema: () => ({ checked: false, unknown_arguments: [] }),
    };

    const result = await runValidate(makeCtx(), scanners);

    expect(result.passed).toBe(false);
    expect(result.validate_incomplete).toBe(true);
    expect(result.validate_not_run).toBe(reason);
    expect(result.checks_ran).not.toContain("terraform-validate");
  });

  it("carves pre-existing fmt drift out of the gate but gates on new drift", async () => {
    const scanners: ValidateScanners = {
      // one file drifted before this run (old.tf), one the fix left dirty (new.tf).
      scanFmt: async () => ran("terraform-fmt", [fmtConcern("old.tf"), fmtConcern("new.tf")]),
      scanValidate: async () => ({
        source: "terraform-validate",
        ran: true,
        concerns: [],
      }),
      scanTflint: async () => ran("tflint", []),
      collectProviderRequirements: () => [],
      initFailures: () => [],
      checkArgumentsAgainstSchema: () => ({
        checked: false,
        unknown_arguments: [],
      }),
    };
    const ctx = makeCtx({ scanSession: { baselineFmtDriftFiles: ["old.tf"] } });

    const result = await runValidate(ctx, scanners);

    expect(result.passed).toBe(false);
    expect(result.preexisting_fmt_drift).toEqual(["old.tf"]);
    expect(result.remaining_issues.map((c: Concern) => c.location.file)).toEqual(["new.tf"]);
    // the schema cross-check was unavailable → advisory omitted, never blocks.
    expect(result.schema_checked).toBe(false);
  });

  it("fails closed when a root ran but could not be validated", async () => {
    const scanners: ValidateScanners = {
      scanFmt: async () => ran("terraform-fmt", []),
      scanValidate: async () => ({
        source: "terraform-validate",
        ran: true,
        concerns: [],
        unvalidated: 1,
      }),
      scanTflint: async () => ran("tflint", []),
      collectProviderRequirements: () => [],
      initFailures: () => [],
      checkArgumentsAgainstSchema: () => ({
        checked: true,
        unknown_arguments: [],
      }),
    };

    const result = await runValidate(makeCtx(), scanners);

    expect(result.passed).toBe(false);
    expect(result.validate_incomplete).toBe(true);
  });

  it("does not pass a root whose init failed, and says what init said", async () => {
    // a module bumped to a major that needs a newer provider than the root
    // pins: init fails, validate reads nothing, and the clean list used to be
    // reported as a pass
    const error =
      "Error: Failed to query available provider packages — Could not retrieve the list of " +
      "available versions for provider hashicorp/aws: no available releases match the given " +
      "constraints >= 6.42.0, ~> 5.0";
    const scanners: ValidateScanners = {
      scanFmt: async () => ran("terraform-fmt", []),
      scanValidate: async () => ({ source: "terraform-validate", ran: true, concerns: [] }),
      scanTflint: async () => ran("tflint", []),
      collectProviderRequirements: () => [],
      initFailures: () => [{ root: "env/dev", error }],
      checkArgumentsAgainstSchema: () => ({ checked: false, unknown_arguments: [] }),
    };

    const result = await runValidate(makeCtx(), scanners);

    expect(result.passed).toBe(false);
    expect(result.validate_incomplete).toBe(true);
    expect(result.init_failed).toEqual([{ root: "env/dev", error }]);
  });
  describe("paths and a tflint that did not run", () => {
    const base = (over: Partial<ValidateScanners> = {}): ValidateScanners => ({
      scanFmt: async () =>
        ran("terraform-fmt", [fmtConcern("modules/a/main.tf"), fmtConcern("env/b.tf")]),
      scanValidate: async () => ({ source: "terraform-validate", ran: true, concerns: [] }),
      scanTflint: async () => ran("tflint", []),
      collectProviderRequirements: () => [],
      initFailures: () => [],
      checkArgumentsAgainstSchema: () => ({ checked: false, unknown_arguments: [] }),
      ...over,
    });

    it("limits the fmt and lint concerns to the paths asked for (a glob, a file or a directory)", async () => {
      for (const paths of [["modules/**/*.tf"], ["modules/a/main.tf"], ["modules"]]) {
        const result = await runValidate(makeCtx(), base(), paths);
        expect(result.remaining_issues.map((c: Concern) => c.location.file)).toEqual([
          "modules/a/main.tf",
        ]);
      }
      const all = await runValidate(makeCtx(), base());
      expect(all.remaining_issues).toHaveLength(2);
    });

    it("does not pass when tflint was asked for and did not run", async () => {
      const reason = "tflint not installed";
      const scanners = base({
        scanFmt: async () => ran("terraform-fmt", []),
        scanTflint: async () => ({
          source: "tflint",
          ran: false,
          skipped_reason: reason,
          concerns: [],
        }),
      });
      const result = await runValidate(makeCtx(), scanners);
      expect(result.passed).toBe(false);
      expect(result.tflint_not_run).toBe(reason);
    });

    it("still passes when tflint is switched off by the operator", async () => {
      const ctx = makeCtx();
      (ctx.payload as { toolsEnabled: unknown }).toolsEnabled = parseToolSelection("all,-tflint");
      const result = await runValidate(
        ctx,
        base({ scanFmt: async () => ran("terraform-fmt", []) }),
      );
      expect(result.passed).toBe(true);
      expect(result.tflint_not_run).toBeUndefined();
    });
  });

  it("threads the tools_network egress directive into tflint (same posture as terraform_scan)", async () => {
    // regression guard: validate used to call scanTflint(cwd) bare, spawning
    // tflint (and its network-fetching --init) with OPEN egress under
    // `tools_network: deny` — and the per-dir init memo made whichever call
    // ran first win for the whole process.
    const scanTflint = vi.fn(async (_cwd: string, network?: unknown) => {
      expect(network).toBeDefined();
      return ran("tflint", []);
    });
    const scanners: ValidateScanners = {
      scanFmt: async () => ran("terraform-fmt", []),
      scanValidate: async () => ({ source: "terraform-validate", ran: true, concerns: [] }),
      scanTflint: scanTflint as unknown as ValidateScanners["scanTflint"],
      collectProviderRequirements: () => [],
      initFailures: () => [],
      checkArgumentsAgainstSchema: () => ({ checked: true, unknown_arguments: [] }),
    };
    const ctx = makeCtx();
    const directive = parseToolsNetwork("deny");
    (ctx.payload as { toolsNetwork?: unknown }).toolsNetwork = directive;

    await runValidate(ctx, scanners);

    expect(scanTflint).toHaveBeenCalledTimes(1);
    expect(scanTflint.mock.calls[0]?.[1]).toBe(directive);
  });
});

describe("runInfracostDiff (injected runners)", () => {
  const breakdownJson = JSON.stringify({
    totalMonthlyCost: "12.50",
    currency: "USD",
  });

  function runners(over: Partial<InfracostRunners> = {}): InfracostRunners {
    return {
      runInfracostBreakdown: async () => ({
        status: 0,
        stdout: breakdownJson,
        stderr: "",
        missing: false,
      }),
      infracostBaseline: async () => null,
      ...over,
    };
  }

  it("does not hand the key to infracost on an untrusted tree", async () => {
    vi.stubEnv("INFRACOST_API_KEY", "ic-key");
    markTreeUntrusted("pull request #7 comes from a fork");
    const breakdown = vi.fn();
    try {
      const result = await runInfracostDiff(
        makeCtx(),
        runners({ runInfracostBreakdown: breakdown }),
      );
      expect(result).toMatchObject({ ok: false, code: "tree_untrusted", ran: false });
      expect(breakdown).not.toHaveBeenCalled();
    } finally {
      resetTreeTrust();
    }
  });

  it.each(["-infracost", "none"])("never runs infracost under tools_enabled: %s", async (list) => {
    vi.stubEnv("INFRACOST_API_KEY", "ic-key");
    const ctx = makeCtx();
    (ctx.payload as { toolsEnabled: unknown }).toolsEnabled = parseToolSelection(list);
    const breakdown = vi.fn();
    const result = await runInfracostDiff(ctx, runners({ runInfracostBreakdown: breakdown }));
    expect(result).toMatchObject({ ok: false, code: "infracost_not_enabled", ran: false });
    expect(JSON.stringify(result)).toContain("tools_enabled");
    expect(breakdown).not.toHaveBeenCalled();
  });

  it("skips (opt-in) when INFRACOST_API_KEY is unset", async () => {
    vi.stubEnv("INFRACOST_API_KEY", "");
    const result = await runInfracostDiff(makeCtx(), runners());
    expect(result).toMatchObject({
      ok: false,
      code: "infracost_key_unset",
      ran: false,
    });
  });

  it("skips when the infracost CLI is absent", async () => {
    vi.stubEnv("INFRACOST_API_KEY", "ic-key");
    const result = await runInfracostDiff(
      makeCtx(),
      runners({
        runInfracostBreakdown: async () => ({
          status: 0,
          stdout: "",
          stderr: "",
          missing: true,
        }),
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      code: "infracost_not_installed",
    });
  });

  it("reports not run, never a failure, when infracost was refused where no sandbox exists", async () => {
    vi.stubEnv("INFRACOST_API_KEY", "ic-key");
    const baseline = vi.fn();
    const result = await runInfracostDiff(
      makeCtx(),
      runners({
        runInfracostBreakdown: async () => ({
          status: -1,
          stdout: "",
          stderr: "not run: `infracost` reads code from the tree, so it was not run on the host.",
          missing: false,
          refused: true,
        }),
        infracostBaseline: baseline,
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      code: "infracost_not_run",
      ran: false,
      skipped_reason: expect.stringMatching(/not run: `infracost`/),
    });
    expect(baseline).not.toHaveBeenCalled();
  });

  it("hands infracost the run's tools_network directive", async () => {
    vi.stubEnv("INFRACOST_API_KEY", "ic-key");
    const breakdown = vi.fn(async () => ({
      status: 0,
      stdout: breakdownJson,
      stderr: "",
      missing: false,
    }));
    const ctx = makeCtx();
    const directive = parseToolsNetwork("deny");
    (ctx.payload as { toolsNetwork?: unknown }).toolsNetwork = directive;
    await runInfracostDiff(ctx, runners({ runInfracostBreakdown: breakdown }));
    expect(breakdown).toHaveBeenCalledWith(expect.any(String), "ic-key", directive);
  });

  it("skips on unparseable infracost json", async () => {
    vi.stubEnv("INFRACOST_API_KEY", "ic-key");
    const result = await runInfracostDiff(
      makeCtx(),
      runners({
        runInfracostBreakdown: async () => ({
          status: 0,
          stdout: "not json",
          stderr: "",
          missing: false,
        }),
      }),
    );
    expect(result).toMatchObject({ ok: false, code: "infracost_parse_error" });
  });

  it("reports the current cost and records the cost direction when there is no baseline", async () => {
    vi.stubEnv("INFRACOST_API_KEY", "ic-key");
    const ctx = makeCtx();

    const result = await runInfracostDiff(ctx, runners());

    expect(result).toMatchObject({
      ok: true,
      ran: true,
      currency: "USD",
      current_monthly_cost: 12.5,
      monthly_delta: null,
    });
    expect(result.note).toContain("Baseline cost unavailable");
    expect(ctx.toolState.scanSession?.lastCostDirection).toBeDefined();
  });
});

describe("runPlan (injected runners)", () => {
  function summary(over: Partial<PlanSummary> = {}): PlanSummary {
    return {
      add: 0,
      change: 0,
      destroy: 0,
      changed: [],
      destructive: [],
      hasDestroyOrReplace: false,
      moved: [],
      ...over,
    };
  }

  function runners(over: Partial<PlanRunners> = {}): PlanRunners {
    return {
      hasCloudCredentials: () => true,
      planOneRoot: async () => ({ ran: true, summary: summary(), stable: true }),
      ...over,
    };
  }

  it("skips when no cloud credentials are detected", async () => {
    const result = await runPlan(makeCtx(), runners({ hasCloudCredentials: () => false }));
    expect(result).toMatchObject({
      ok: false,
      code: "no_cloud_credentials",
      ran: false,
    });
  });

  it("refuses to run once the run has read text from somebody without write access", async () => {
    const planOneRoot = vi.fn(async () => ({ ran: true, summary: summary(), stable: true }));
    const ctx = makeCtx({ untrustedTextReason: "it read an issue from an outsider" });
    await expect(runPlan(ctx, runners({ planOneRoot }))).rejects.toThrow(
      /terraform_plan blocked: it read an issue from an outsider/,
    );
    expect(planOneRoot).not.toHaveBeenCalled();
  });

  it("a new plan voids the reviewed-plan binding: the review must be recorded again for it", async () => {
    const ctx = makeCtx();
    const session = scanSessionOf(ctx.toolState);
    session.refactorReviewedPlan = true;
    session.refactorReviewedPlanFingerprint = "the-plan-that-was-reviewed";
    await runPlan(ctx, runners());
    expect(session.refactorReviewedPlanFingerprint).toBeUndefined();
    // the boolean stays: the third-party adoption gate still sees that an adoption was recorded
    expect(session.refactorReviewedPlan).toBe(true);
  });

  it("scrubs secrets out of the plan text it hands the model", async () => {
    const text = [
      "  # aws_db_instance.main will be updated in-place",
      '      ~ password            = "hunter2-literal" -> "correct-horse-battery"',
      '      ~ engine_version      = "15.3" -> "15.4"',
      "      + token               = ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    ].join("\n");
    const result = await runPlan(
      makeCtx(),
      runners({
        planOneRoot: async () => ({
          ran: true,
          summary: summary({ change: 1 }),
          stable: true,
          planText: text,
        }),
      }),
    );
    expect(result.plan_text).toContain("engine_version");
    expect(result.plan_text).toContain("15.4");
    expect(result.plan_text).not.toContain("hunter2-literal");
    expect(result.plan_text).not.toContain("correct-horse-battery");
    expect(result.plan_text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("aggregates a clean plan and records blast tier + idempotency on toolState", async () => {
    const ctx = makeCtx();

    const result = await runPlan(ctx, runners());

    expect(result).toMatchObject({
      ok: true,
      ran: true,
      to_add: 0,
      to_change: 0,
      to_destroy: 0,
      has_destroy_or_replace: false,
      needs_human: false,
    });
    expect(ctx.toolState.scanSession?.lastBlastTier).toBeDefined();
    expect(ctx.toolState.scanSession?.lastIdempotent).toBe(true);
    expect(ctx.toolState.scanSession?.plannedDestroy).toEqual({
      stateful: [],
      ephemeral: [],
    });
  });

  it("names what the plan would change, by address, for the tools that trace it to a cause", async () => {
    const changed = [{ address: 'aws_sqs_queue.queues["a"]', action: "update" }];
    const result = await runPlan(
      makeCtx(),
      runners({
        planOneRoot: async () => ({
          ran: true,
          summary: summary({ change: 1, changed }),
          stable: true,
        }),
      }),
    );
    expect(result.changed).toEqual(changed);
    expect((await runPlan(makeCtx(), runners())).changed).toBeUndefined();
  });

  it("records the pure-move VERDICT, not just the totals (the refactor proof gate reads it)", async () => {
    // an empty plan is not a pure move — a pure move MOVES something. The gate
    // that accepts a plan in place of the equivalence check must be able to
    // tell the two apart, which bare totals cannot.
    const empty = makeCtx();
    await runPlan(empty, runners());
    expect(empty.toolState.scanSession?.lastPlanTotals).toEqual({
      to_add: 0,
      to_change: 0,
      to_destroy: 0,
      destructive: 0,
    });
    expect(empty.toolState.scanSession?.lastPlanPureMove).toBe(false);

    const moved = makeCtx();
    await runPlan(
      moved,
      runners({
        planOneRoot: async () => ({
          ran: true,
          summary: summary({
            moved: [{ address: "module.s.aws_s3_bucket.b", previousAddress: "aws_s3_bucket.b" }],
          }),
          stable: true,
        }),
      }),
    );
    expect(moved.toolState.scanSession?.lastPlanPureMove).toBe(true);
  });

  it("concatenates the per-root pairings and stamps the tree they describe", async () => {
    // pairing must happen per ROOT (two roots are two state files); the session
    // carries the union plus a fingerprint of the tree the plan saw, so a later
    // equivalence check can tell a stale pairing from a current one.
    const ctx = makeCtx();
    const pairsFor = (create: string) => ({
      moves: [],
      ambiguous: [],
      unmatchedCreates: [create],
      unmatchedDeletes: [],
    });
    let call = 0;
    await runPlan(
      ctx,
      runners({
        planOneRoot: async () => ({
          ran: true,
          summary: summary(),
          stable: true,
          pairs: pairsFor(`aws_s3_bucket.r${call++}`),
        }),
      }),
    );
    const recorded = ctx.toolState.scanSession?.lastPlanPairs;
    expect(recorded?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(recorded?.pairs.unmatchedCreates).toEqual(["aws_s3_bucket.r0"]);
  });

  it("leaves no pairing behind when the plan could not be read back", async () => {
    const ctx = makeCtx();
    ctx.toolState.scanSession = {
      lastPlanPairs: {
        fingerprint: "from-an-earlier-plan",
        pairs: { moves: [], ambiguous: [], unmatchedCreates: [], unmatchedDeletes: [] },
      },
    };
    await runPlan(ctx, runners());
    // an earlier plan's pairing must never stand in for this one's.
    expect(ctx.toolState.scanSession?.lastPlanPairs).toBeUndefined();
    // ...but the tree the plan SAW is still recorded: the refactor proof gate
    // needs it for a plan that was never paired at all.
    expect(ctx.toolState.scanSession?.lastPlanFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("discards the pairing when only SOME roots could be read back", async () => {
    // concatenating a partial capture would look whole, and the equivalence
    // check would then record `plan_corroborated` — a claim that a real plan of
    // this tree agreed — while one root's half was never examined.
    const ctx = makeCtx();
    const cwd = ctx.payload.cwd as string;
    for (const env of ["dev", "prod"]) {
      mkdirSync(join(cwd, "env", env), { recursive: true });
      writeFileSync(
        join(cwd, "env", env, "main.tf"),
        `provider "aws" {\n  region = "eu-west-2"\n}\n`,
      );
    }
    let call = 0;
    await runPlan(
      ctx,
      runners({
        planOneRoot: async () => ({
          ran: true,
          summary: summary(),
          stable: true,
          pairs:
            call++ === 0
              ? {
                  moves: [],
                  ambiguous: [],
                  unmatchedCreates: ["aws_s3_bucket.a"],
                  unmatchedDeletes: [],
                }
              : undefined,
        }),
      }),
    );
    expect(call).toBeGreaterThan(1); // the tree really did produce two roots
    expect(ctx.toolState.scanSession?.lastPlanPairs).toBeUndefined();
  });

  it("records which roots the plan covered, so a skipped root is not mistaken for a clean one", async () => {
    const ctx = makeCtx();
    const cwd = ctx.payload.cwd as string;
    for (const env of ["dev", "prod"]) {
      mkdirSync(join(cwd, "env", env), { recursive: true });
      writeFileSync(
        join(cwd, "env", env, "main.tf"),
        `provider "aws" {\n  region = "eu-west-2"\n}\n`,
      );
    }
    let call = 0;
    await runPlan(
      ctx,
      runners({
        planOneRoot: async () =>
          call++ === 0
            ? { ran: true, summary: summary(), stable: true }
            : { ran: false, skipReason: "init failed" },
      }),
    );
    const roots = ctx.toolState.scanSession?.lastPlanRoots;
    expect(roots?.all).toHaveLength(2);
    expect(roots?.planned).toHaveLength(1);
    expect(roots?.all).toEqual(expect.arrayContaining(roots?.planned ?? []));
  });

  it("escalates to human review when a stateful resource would be destroyed", async () => {
    const ctx = makeCtx();
    const runner: PlanRunners = runners({
      planOneRoot: async () => ({
        ran: true,
        stable: true,
        summary: summary({
          destroy: 1,
          changed: [{ address: "aws_db_instance.main", action: "delete" }],
          destructive: [{ address: "aws_db_instance.main", action: "delete" }],
          hasDestroyOrReplace: true,
        }),
      }),
    });

    const result = await runPlan(ctx, runner);

    expect(result).toMatchObject({
      ok: true,
      has_destroy_or_replace: true,
      needs_human: true,
    });
    expect(result.stateful_destructive.length).toBeGreaterThan(0);
  });

  it("skips when every root fails to plan and maps the reason to a code", async () => {
    const result = await runPlan(
      makeCtx(),
      runners({
        planOneRoot: async () => ({
          ran: false,
          skipReason: "terraform not installed",
        }),
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      code: "terraform_not_installed",
    });
  });
});

describe("runValidate records its verdict for the push and PR gates", () => {
  const scanners = (fmtConcerns: Concern[]): ValidateScanners => ({
    scanFmt: async () => ran("terraform-fmt", fmtConcerns),
    scanValidate: async () => ({ source: "terraform-validate", ran: true, concerns: [] }),
    scanTflint: async () => ran("tflint", []),
    collectProviderRequirements: () => [],
    initFailures: () => [],
    checkArgumentsAgainstSchema: () => ({ checked: true, unknown_arguments: [] }),
  });

  it("stores a pass, bound to the tree it ran on", async () => {
    const ctx = makeCtx();
    await runValidate(ctx, scanners([]));
    const v = (ctx.toolState as { scanSession?: { validation?: unknown } }).scanSession?.validation;
    expect(v).toMatchObject({ passed: true, tree_fingerprint: expect.any(String) });
  });

  const recorded = (ctx: LocalToolContext) => scanSessionOf(ctx.toolState).validation;

  it("records a verdict about the whole tree even when `paths` narrows the report", async () => {
    const ctx = makeCtx();
    // a fmt failure OUTSIDE the scope the caller asked about
    const result = await runValidate(ctx, scanners([fmtConcern("other/main.tf")]), ["envs/dev"]);
    expect(result.passed).toBe(true); // the report is scoped, as documented
    expect(recorded(ctx)?.passed).toBe(false); // the push gates are not
    expect(result.gate_blockers).toEqual([expect.stringContaining("issue(s) over the whole tree")]);
  });

  it("records no pass when terraform validate and fmt never ran (terraform absent)", async () => {
    const ctx = makeCtx();
    const absent: ValidateScanners = {
      ...scanners([]),
      scanFmt: async () => ({
        source: "terraform-fmt",
        ran: false,
        skipped_reason: "terraform not installed",
        concerns: [],
      }),
      scanValidate: async () => ({
        source: "terraform-validate",
        ran: false,
        skipped_reason: "terraform not installed",
        concerns: [],
      }),
    };
    const result = await runValidate(ctx, absent);
    expect(recorded(ctx)?.passed).toBe(false);
    expect(result.gate_blockers).toEqual([
      expect.stringContaining("terraform fmt did not run (terraform not installed)"),
      expect.stringContaining("terraform validate did not run (terraform not installed)"),
    ]);
  });

  it("an operator who switched tflint off is not penalised for it", async () => {
    const ctx = makeCtx();
    (ctx.payload as { toolsEnabled: unknown }).toolsEnabled = parseToolSelection("-tflint");
    const result = await runValidate(ctx, {
      ...scanners([]),
      scanTflint: async () => ({ source: "tflint", ran: false, concerns: [] }),
    });
    expect(recorded(ctx)?.passed).toBe(true);
    expect(result.gate_blockers).toEqual([]);
  });

  it("a tflint that was asked for and did not run blocks the recorded verdict", async () => {
    const ctx = makeCtx();
    await runValidate(ctx, {
      ...scanners([]),
      scanTflint: async () => ({ source: "tflint", ran: false, concerns: [] }),
    });
    expect(recorded(ctx)?.passed).toBe(false);
  });

  it("binds the verdict to the tree it ran on, and to none when the tree changed under the scanners", async () => {
    const stable = makeCtx();
    await runValidate(stable, scanners([]));
    expect(recorded(stable)?.tree_fingerprint).toEqual(expect.any(String));

    const moving = makeCtx();
    const cwd = moving.payload.cwd as string;
    await runValidate(moving, {
      ...scanners([]),
      // the scanners run code from the checkout: one of them rewrites a source file
      scanValidate: async () => {
        writeFileSync(join(cwd, "main.tf"), 'resource "x" "y" {}\n');
        return { source: "terraform-validate", ran: true, concerns: [] };
      },
    });
    expect(recorded(moving)?.passed).toBe(true);
    expect(recorded(moving)?.tree_fingerprint).toBeUndefined();
  });

  it("stores a failure, and the latest call wins", async () => {
    const ctx = makeCtx();
    await runValidate(ctx, scanners([fmtConcern("main.tf")]));
    const session = () =>
      (ctx.toolState as { scanSession?: { validation?: { passed: boolean } } }).scanSession;
    expect(session()?.validation?.passed).toBe(false);
    await runValidate(ctx, scanners([]));
    expect(session()?.validation?.passed).toBe(true);
  });
});
