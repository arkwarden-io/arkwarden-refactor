import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalToolContext } from "#app/mcp/localContext";
import type { FoldGroup, FoldMove, FoldReport, FoldRequest } from "#app/mcp/terraform/folder";
import { type FoldRunners, runFoldForEach } from "#app/mcp/terraform/tools/foldForEach";
import { markTreeUntrusted, resetTreeTrust } from "#app/mcp/terraform/treeTrust";

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

// The engine is a binary this repository does not build, so it is a fake that
// plays its contract against FIXTURES: `before/` is a repository with two
// foldable groups, and `all/`, `sqs/`, `logs/` are what the engine writes for
// folding both, or one (the files are the engine's own output for these inputs,
// copied from its golden test). What these tests pin is what the TOOL does with
// the engine's answer and a plan's: which groups it keeps, that what it does not
// keep is put back byte for byte, and the order of its refusals.

const FIXTURES = join(import.meta.dirname, "..", "__fixtures__", "fold");

const SQS: FoldGroup = {
  address: "aws_sqs_queue.sqs_queues",
  type: "aws_sqs_queue",
  name: "sqs_queues",
  file: "sqs.tf",
  keys: ["billing", "emails", "orders"],
  fields: ["message_retention_seconds", "name", "tags_team", "visibility_timeout_seconds"],
};
const LOGS: FoldGroup = {
  address: "aws_cloudwatch_log_group.cloudwatch_log_groups",
  type: "aws_cloudwatch_log_group",
  name: "cloudwatch_log_groups",
  file: "logs.tf",
  keys: ["api", "web", "worker"],
  fields: ["name", "retention_in_days"],
};

const movesOf = (g: FoldGroup): FoldMove[] =>
  g.keys.map((k) => ({
    from: `${g.type}.${k}`,
    to: `${g.address}["${k}"]`,
  }));

const tempDirs: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-fold-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  resetTreeTrust();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo(over: Record<string, unknown> = {}): { ctx: LocalToolContext; cwd: string } {
  const cwd = tmp();
  cpSync(join(FIXTURES, "before"), cwd, { recursive: true });
  const ctx = {
    payload: { cwd, ...over },
    toolState: {},
    tmpdir: tmp(),
  } as unknown as LocalToolContext;
  return { ctx, cwd };
}

function snapshotOf(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir)
      .filter((f) => f.endsWith(".tf"))
      .sort()
      .map((f) => [f, readFileSync(join(dir, f), "utf8")]),
  );
}

/** which fixture the engine's output for `only` is: all, or the one group. */
function scenario(only: readonly string[] | undefined): "all" | "sqs" | "logs" | undefined {
  const picked = new Set(only ?? [SQS.address, LOGS.address]);
  if (picked.has(SQS.address) && picked.has(LOGS.address)) return "all";
  if (picked.has(SQS.address)) return "sqs";
  if (picked.has(LOGS.address)) return "logs";
  return undefined;
}

const FILES: Record<string, string[]> = {
  all: ["locals.tf", "logs.tf", "moves.tf", "sqs.tf"],
  sqs: ["locals.tf", "moves.tf", "sqs.tf"],
  logs: ["locals.tf", "logs.tf", "moves.tf"],
};

/** the engine's contract, played against the fixtures. */
function fakeFolder(
  calls: FoldRequest[] = [],
  overrides: { notes?: string[]; groups?: FoldGroup[] } = {},
): FoldRunners["folder"] {
  return (request) => {
    calls.push(request);
    const which = scenario(request.only);
    const groups = (overrides.groups ?? [SQS, LOGS]).filter(
      (g) => !request.only || request.only.includes(g.address),
    );
    const report: FoldReport = {
      groups,
      moves: groups.flatMap(movesOf),
      notes: overrides.notes ?? [],
      files: which ? (FILES[which] ?? []) : [],
    };
    if (!request.dryRun && which) {
      for (const f of FILES[which] ?? []) {
        writeFileSync(join(request.dir, f), readFileSync(join(FIXTURES, which, f)));
      }
    }
    return { ok: true, report };
  };
}

/** a plan result as `runPlan` gives it, for the tree as it stands. */
const clean = (moved = 6) => ({
  ok: true,
  ran: true,
  roots_planned: ["."],
  to_add: 0,
  to_change: 0,
  to_destroy: 0,
  moved_count: moved,
  refactor_safe: moved > 0,
});
const dirty = (changed: { address: string; action: string }[]) => ({
  ok: true,
  ran: true,
  roots_planned: ["."],
  to_add: changed.filter((c) => c.action === "create").length,
  to_change: changed.filter((c) => c.action === "update").length,
  to_destroy: 0,
  moved_count: 0,
  refactor_safe: false,
  changed,
});

function runners(
  plans: Record<string, any>[],
  calls: FoldRequest[] = [],
  folder = fakeFolder(calls),
): FoldRunners & { plan: ReturnType<typeof vi.fn> } {
  const plan = vi.fn();
  for (const p of plans) plan.mockResolvedValueOnce(p);
  return { folder, plan };
}

describe("terraform_fold_for_each — dry run", () => {
  it("reports the engine's groups and writes nothing", async () => {
    const { ctx, cwd } = repo();
    const before = snapshotOf(cwd);
    const r = runners([]);
    const out = await runFoldForEach(ctx, { dry_run: true }, r);
    expect(out).toMatchObject({ ok: true, dry_run: true, moves: 6 });
    expect((out as { groups: FoldGroup[] }).groups.map((g) => g.address)).toEqual([
      SQS.address,
      LOGS.address,
    ]);
    expect(snapshotOf(cwd)).toEqual(before);
    expect(r.plan).not.toHaveBeenCalled();
  });

  it("says what the engine left alone, and why", async () => {
    const { ctx } = repo();
    const notes = ["aws_sqs_queue: a, b stay as they are: they differ in a block"];
    const out = await runFoldForEach(
      ctx,
      { dry_run: true },
      {
        ...runners([]),
        folder: fakeFolder([], { notes }),
      },
    );
    expect(out).toMatchObject({ left_alone: notes });
  });

  it("skips (does not fail) when the engine is not installed", async () => {
    const { ctx } = repo();
    const out = await runFoldForEach(
      ctx,
      { dry_run: true },
      {
        plan: vi.fn(),
        folder: () => ({
          ok: false,
          code: "arkwarden_import_not_installed",
          detail: "not on PATH",
        }),
      },
    );
    expect(out).toMatchObject({ ok: false, code: "arkwarden_import_not_installed" });
  });
});

describe("terraform_fold_for_each — kept on a plan of moves", () => {
  it("keeps every group when the plan shows only moves, and records nothing it should not", async () => {
    const { ctx, cwd } = repo();
    const calls: FoldRequest[] = [];
    const r = runners([clean(6)], calls);
    const out = (await runFoldForEach(ctx, {}, r)) as Record<string, any>;

    expect(out).toMatchObject({
      ok: true,
      accepted: true,
      rejected_groups: [],
      plan: { moved_count: 6, refactor_safe: true, to_add: 0, to_change: 0, to_destroy: 0 },
    });
    expect(out.accepted_groups.map((g: FoldGroup) => g.address)).toEqual([
      SQS.address,
      LOGS.address,
    ]);
    expect(out.files_changed).toEqual(FILES.all);
    expect(snapshotOf(cwd)).toEqual(snapshotOf(join(FIXTURES, "all")));
    expect(r.plan).toHaveBeenCalledTimes(1);
    // the engine is asked first what it would write, then to write it
    expect(calls.map((c) => c.dryRun)).toEqual([true, true, false]);
    expect(out.pr_summary).toContain("only moves");
    expect(out.pr_summary).toContain("`aws_sqs_queue.sqs_queues`");
    expect(out.pr_summary).toContain(
      '`aws_sqs_queue.billing` → `aws_sqs_queue.sqs_queues["billing"]`',
    );
    expect(out.next).toMatch(/Do NOT run terraform_equivalence_check/);
  });

  it("folds only the groups it is asked to", async () => {
    const { ctx, cwd } = repo();
    const calls: FoldRequest[] = [];
    const r = runners([clean(3)], calls);
    const out = (await runFoldForEach(ctx, { groups: [SQS.address] }, r)) as Record<string, any>;

    expect(out.accepted_groups.map((g: FoldGroup) => g.address)).toEqual([SQS.address]);
    expect(snapshotOf(cwd)).toEqual(snapshotOf(join(FIXTURES, "sqs")));
    expect(calls.at(-1)?.only).toEqual([SQS.address]);
  });

  it("refuses a group the engine did not propose, before writing anything", async () => {
    const { ctx, cwd } = repo();
    const before = snapshotOf(cwd);
    await expect(
      runFoldForEach(ctx, { groups: ["aws_sqs_queue.nope"] }, runners([])),
    ).rejects.toThrow(/no such group: aws_sqs_queue\.nope/);
    expect(snapshotOf(cwd)).toEqual(before);
  });

  it("does not keep a fold on a plan with no moves and no changes", async () => {
    const { ctx, cwd } = repo();
    const before = snapshotOf(cwd);
    const out = (await runFoldForEach(ctx, {}, runners([clean(0)]))) as Record<string, any>;
    expect(out).toMatchObject({ accepted: false, reverted: true });
    expect(out.rejected_groups[0].reason).toMatch(/shows 0 move\(s\) and the fold made 6/);
    expect(snapshotOf(cwd)).toEqual(before);
  });
});

describe("terraform_fold_for_each — a clean plan that does not cover the fold", () => {
  const unproven: [string, Record<string, any>, RegExp][] = [
    [
      "the root holding the directory was skipped",
      { ...clean(6), roots_skipped: [{ dir: ".", reason: "terraform init failed" }] },
      /root \. was not planned \(terraform init failed\)/,
    ],
    [
      "only another root was planned",
      { ...clean(6), roots_planned: ["other"] },
      /no planned root contains \./,
    ],
    [
      "no root was reported as planned",
      { ...clean(6), roots_planned: undefined },
      /no planned root/,
    ],
    ["it saw fewer moves than the fold made", clean(5), /shows 5 move\(s\) and the fold made 6/],
    ["it is not a pure-move plan", { ...clean(6), refactor_safe: false }, /refactor_safe/],
  ];
  for (const [name, plan, reason] of unproven) {
    it(`puts the fold back when ${name}`, async () => {
      const { ctx, cwd } = repo();
      const before = snapshotOf(cwd);
      const out = (await runFoldForEach(ctx, {}, runners([plan]))) as Record<string, any>;
      expect(out).toMatchObject({ accepted: false, reverted: true, accepted_groups: [] });
      expect(out.rejected_groups).toHaveLength(2);
      expect(out.rejected_groups[0].reason).toMatch(reason);
      expect(snapshotOf(cwd)).toEqual(before);
    });
  }

  it("keeps the fold of a subdirectory when the plan covered the root above it", async () => {
    const { ctx, cwd } = repo();
    mkdirSync(join(cwd, "stack"));
    for (const f of readdirSync(cwd).filter((n) => n.endsWith(".tf"))) {
      cpSync(join(cwd, f), join(cwd, "stack", f));
    }
    const out = await runFoldForEach(
      ctx,
      { dir: "stack" },
      runners([{ ...clean(6), roots_planned: ["stack"] }]),
    );
    expect(out).toMatchObject({ accepted: true });
    const skipped = await runFoldForEach(
      ctx,
      { dir: "stack" },
      runners([{ ...clean(6), roots_skipped: [{ dir: "stack/inner" }] }]),
    );
    expect(skipped).toMatchObject({ accepted: false });
  });
});

describe("terraform_fold_for_each — symlinks and writes beyond the announcement", () => {
  const outsideDir = () => {
    const dir = tmp();
    writeFileSync(join(dir, "victim.tf"), "# not ours\n");
    return dir;
  };

  it("refuses a preview file that is a symlink, before the engine writes", async () => {
    const { ctx, cwd } = repo();
    const outside = outsideDir();
    rmSync(join(cwd, "moves.tf"), { force: true });
    symlinkSync(join(outside, "victim.tf"), join(cwd, "moves.tf"));
    const calls: FoldRequest[] = [];
    await expect(runFoldForEach(ctx, {}, runners([], calls))).rejects.toThrow(
      /moves\.tf \(`moves\.tf` is a symlink\)/,
    );
    expect(calls.every((c) => c.dryRun)).toBe(true);
    expect(readFileSync(join(outside, "victim.tf"), "utf8")).toBe("# not ours\n");
  });

  it("refuses a preview file under a symlinked directory that leaves the workspace", async () => {
    const { ctx, cwd } = repo();
    const outside = outsideDir();
    symlinkSync(outside, join(cwd, "link"));
    const base = fakeFolder();
    const folder: FoldRunners["folder"] = (request) => {
      const out = base(request);
      if (out.ok && request.dryRun) out.report.files = [...out.report.files, "link/new.tf"];
      return out;
    };
    const calls: FoldRequest[] = [];
    await expect(
      runFoldForEach(
        ctx,
        {},
        {
          plan: vi.fn(),
          folder: (r) => {
            calls.push(r);
            return folder(r);
          },
        },
      ),
    ).rejects.toThrow(/link\/new\.tf \(`link` is a symlink\)/);
    expect(calls.every((c) => c.dryRun)).toBe(true);
    expect(readdirSync(outside)).toEqual(["victim.tf"]);
  });

  it("refuses a dir that is itself a symlink", async () => {
    const { ctx, cwd } = repo();
    symlinkSync(cwd, join(cwd, "self"));
    await expect(runFoldForEach(ctx, { dir: "self" }, runners([]))).rejects.toThrow(
      /must not be a symlink/,
    );
  });

  it("restores and refuses when a reported file became a symlink during the write", async () => {
    const { ctx, cwd } = repo();
    const outside = outsideDir();
    const before = snapshotOf(cwd);
    const base = fakeFolder();
    const folder: FoldRunners["folder"] = (request) => {
      const out = base(request);
      if (out.ok && !request.dryRun) {
        rmSync(join(request.dir, "moves.tf"));
        symlinkSync(join(outside, "victim.tf"), join(request.dir, "moves.tf"));
      }
      return out;
    };
    const plan = vi.fn();
    await expect(runFoldForEach(ctx, {}, { plan, folder })).rejects.toThrow(
      /went beyond what it announced[\s\S]*moves\.tf \(`moves\.tf` is a symlink\)/,
    );
    expect(plan).not.toHaveBeenCalled();
    expect(readFileSync(join(outside, "victim.tf"), "utf8")).toBe("# not ours\n");
    expect(snapshotOf(cwd)).toEqual(before);
  });

  it("restores and refuses when the engine writes a file it did not report at all", async () => {
    const { ctx, cwd } = repo();
    const before = snapshotOf(cwd);
    const base = fakeFolder();
    const folder: FoldRunners["folder"] = (request) => {
      const out = base(request);
      if (out.ok && !request.dryRun) {
        mkdirSync(join(request.dir, "sub"), { recursive: true });
        writeFileSync(join(request.dir, "sub", "hidden.tf"), "# x\n");
      }
      return out;
    };
    const plan = vi.fn();
    await expect(runFoldForEach(ctx, {}, { plan, folder })).rejects.toThrow(
      /sub\/hidden\.tf \(not announced\)/,
    );
    expect(plan).not.toHaveBeenCalled();
    expect(snapshotOf(cwd)).toEqual(before);
  });
});

describe("terraform_fold_for_each — put back when the plan shows more than moves", () => {
  it("puts back the group the plan blames, keeps the other, and plans again", async () => {
    const { ctx, cwd } = repo();
    const r = runners([
      // first plan, both folded: the queues would be replaced
      dirty([
        { address: 'aws_sqs_queue.sqs_queues["billing"]', action: "update" },
        { address: 'aws_sqs_queue.sqs_queues["emails"]', action: "update" },
      ]),
      // second plan, only the log groups folded
      clean(3),
    ]);
    const out = (await runFoldForEach(ctx, {}, r)) as Record<string, any>;

    expect(out.accepted).toBe(true);
    expect(out.accepted_groups.map((g: FoldGroup) => g.address)).toEqual([LOGS.address]);
    expect(out.rejected_groups).toHaveLength(1);
    expect(out.rejected_groups[0]).toMatchObject({ address: SQS.address });
    expect(out.rejected_groups[0].reason).toMatch(
      /more than moves: update `aws_sqs_queue\.sqs_queues\["billing"\]`/,
    );
    expect(snapshotOf(cwd)).toEqual(snapshotOf(join(FIXTURES, "logs")));
    expect(r.plan).toHaveBeenCalledTimes(2);
    expect(out.pr_summary).toContain("Left as separate resources: `aws_sqs_queue.sqs_queues`");
    expect(out.files_changed).toEqual(FILES.logs);
  });

  it("reads a plan's delete of an OLD address as the group's too", async () => {
    const { ctx } = repo();
    const r = runners([
      dirty([{ address: "aws_cloudwatch_log_group.api", action: "delete" }]),
      clean(3),
    ]);
    const out = (await runFoldForEach(ctx, {}, r)) as Record<string, any>;
    expect(out.rejected_groups.map((g: { address: string }) => g.address)).toEqual([LOGS.address]);
    expect(out.accepted_groups.map((g: FoldGroup) => g.address)).toEqual([SQS.address]);
  });

  it("keeps nothing, and restores every file, when the plan shows a change that is none of the fold's", async () => {
    const { ctx, cwd } = repo();
    const before = snapshotOf(cwd);
    const r = runners([dirty([{ address: "aws_s3_bucket.state", action: "update" }])]);
    const out = (await runFoldForEach(ctx, {}, r)) as Record<string, any>;

    expect(out).toMatchObject({ ok: true, accepted: false, reverted: true });
    expect(out.rejected_groups.map((g: { address: string }) => g.address)).toEqual([
      SQS.address,
      LOGS.address,
    ]);
    expect(out.rejected_groups[0].reason).toContain("none of the folded resources'");
    expect(out.rejected_groups[0].reason).toContain("aws_s3_bucket.state");
    expect(snapshotOf(cwd)).toEqual(before);
    expect(existsSync(join(cwd, "moves.tf"))).toBe(false);
    expect(r.plan).toHaveBeenCalledTimes(1);
  });

  it("rejects both groups, one per plan, when each plan blames the one left, and leaves the tree as it was", async () => {
    const { ctx, cwd } = repo();
    const before = snapshotOf(cwd);
    const r = runners([
      dirty([{ address: 'aws_sqs_queue.sqs_queues["billing"]', action: "update" }]),
      dirty([
        { address: 'aws_cloudwatch_log_group.cloudwatch_log_groups["api"]', action: "update" },
      ]),
    ]);
    const out = (await runFoldForEach(ctx, {}, r)) as Record<string, any>;
    expect(out).toMatchObject({ accepted: false, reverted: true });
    expect(out.rejected_groups).toHaveLength(2);
    expect(snapshotOf(cwd)).toEqual(before);
    expect(r.plan).toHaveBeenCalledTimes(2);
  });
});

describe("terraform_fold_for_each — gates", () => {
  it("keeps nothing when no plan can run, and says the files are as they were", async () => {
    const { ctx, cwd } = repo();
    const before = snapshotOf(cwd);
    const out = await runFoldForEach(
      ctx,
      {},
      runners([
        {
          ok: false,
          ran: false,
          code: "no_cloud_credentials",
          detail: "no cloud credentials detected",
        },
      ]),
    );
    expect(out).toMatchObject({ ok: false, code: "plan_unavailable", reverted: true });
    expect((out as { detail: string }).detail).toContain("no cloud credentials detected");
    expect(snapshotOf(cwd)).toEqual(before);
  });

  it("writes nothing on a tree that must not be executed", async () => {
    markTreeUntrusted("pull request #7 comes from a fork");
    const { ctx, cwd } = repo();
    const before = snapshotOf(cwd);
    const r = runners([]);
    const out = await runFoldForEach(ctx, {}, r);
    expect(out).toMatchObject({ ok: false, code: "tree_untrusted" });
    expect(snapshotOf(cwd)).toEqual(before);
    expect(r.plan).not.toHaveBeenCalled();
  });

  it("refuses, before writing, a fold whose files are outside the allowed paths", async () => {
    // the engine adds moves.tf and appends to locals.tf, and the policy admits neither
    const { ctx, cwd } = repo({ allowedPaths: ["sqs.tf", "logs.tf"] });
    const before = snapshotOf(cwd);
    const calls: FoldRequest[] = [];
    await expect(runFoldForEach(ctx, {}, runners([], calls))).rejects.toThrow(
      /outside the allowed paths[\s\S]*(moves|locals)\.tf/,
    );
    expect(calls.every((c) => c.dryRun)).toBe(true);
    expect(snapshotOf(cwd)).toEqual(before);
  });

  it("refuses a dir that escapes the workspace", async () => {
    const { ctx } = repo();
    await expect(runFoldForEach(ctx, { dir: "../elsewhere" }, runners([]))).rejects.toThrow(
      /must stay inside the workspace/,
    );
  });

  it("skips a directory with nothing to fold, with the engine's reasons", async () => {
    const { ctx } = repo();
    const out = await runFoldForEach(
      ctx,
      {},
      {
        plan: vi.fn(),
        folder: fakeFolder([], { groups: [], notes: ["aws_sqs_queue: only two"] }),
      },
    );
    expect(out).toMatchObject({ ok: false, code: "nothing_to_fold" });
    expect((out as { detail: string }).detail).toContain("only two");
  });

  it("restores what it can and reports it when the engine writes a file it did not announce", async () => {
    const { ctx, cwd } = repo();
    const before = snapshotOf(cwd);
    const base = fakeFolder();
    const folder: FoldRunners["folder"] = (request) => {
      const out = base(request);
      if (out.ok && !request.dryRun) {
        out.report.files = [...out.report.files, "surprise.tf"];
      }
      return out;
    };
    await expect(runFoldForEach(ctx, {}, { plan: vi.fn(), folder })).rejects.toThrow(
      /had not announced \(surprise\.tf\)/,
    );
    expect(snapshotOf(cwd)).toEqual(before);
  });
});
