import {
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
import { setEnvAllowlist } from "@arkwarden/core/secrets";
import { isPathAllowed } from "@arkwarden/sandbox/glob";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COST_FILE } from "#app/brand";

// the guardrails read git through `$` (@arkwarden/sandbox/shell) and run
// gitleaks via `spawnSync` — both are mocked so no real subprocess executes.
const shellMock = vi.hoisted(() => vi.fn());
const spawnSyncMock = vi.hoisted(() => vi.fn());

vi.mock("@arkwarden/sandbox/shell", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@arkwarden/sandbox/shell")>();
  // the mocks list names one per line; `-z` git ends each with a NUL instead
  const $ = (...call: [string, string[], ...unknown[]]) => {
    const out = shellMock(...call);
    return call[1].includes("-z") && call[1].includes("--name-only") && typeof out === "string"
      ? out.replaceAll("\n", "\0")
      : out;
  };
  return { ...actual, $ };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: spawnSyncMock };
});

// the gates read the files they compare in one batch (`readGitFilesAtRef`); answer it from
// the same `git show <ref>:<path>` mock the tests drive
vi.mock("#app/scan/index", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/scan/index")>();
  return {
    ...actual,
    readGitFilesAtRef: (_cwd: string, ref: string, paths: string[]) =>
      new Map(
        paths.map((path) => {
          try {
            const out = shellMock("git", ["show", `${ref}:${path}`], { log: false });
            return [path, typeof out === "string" ? out : null] as const;
          } catch {
            return [path, null] as const;
          }
        }),
      ),
  };
});

// where the working directory sits in its repository, as `git rev-parse --show-toplevel
// --show-prefix` answers it: the gates place a plan's cwd-relative roots and a moved target on
// disk against it. Unset, the working directory IS the repository root.
const placement = vi.hoisted(() => ({ top: undefined as string | undefined, prefix: "" }));
/**
 * What `git ls-tree` prints for a fake tree, in the form real git prints it: a name with a
 * character outside ASCII is C-quoted (`"m\303\263dulo/main.tf"`) unless `-z` is given, which
 * separates records with NUL and prints names as stored. `modes` overrides the 100644 of a path
 * (120000 for a symlink); `hidden` names are left out of a directory listing but answered when
 * asked for by name.
 */
const lsTreeAnswer = (
  args: string[],
  tree: Record<string, string>,
  modes: Record<string, string> = {},
  hidden: ReadonlySet<string> = new Set(),
): string => {
  const zero = args.includes("-z");
  const dash = args.indexOf("--");
  const specs =
    dash === -1 ? [""] : args.slice(dash + 1).map((a) => a.replace(/^:\(literal\)/, ""));
  const quote = (name: string) =>
    zero || !/[^\x20-\x7e]/.test(name)
      ? name
      : `"${[...Buffer.from(name)].map((b) => (b > 0x7e ? `\\${b.toString(8)}` : String.fromCharCode(b))).join("")}"`;
  const entries = new Set<string>();
  for (const spec of specs) {
    if (spec === "" || spec.endsWith("/")) {
      for (const p of Object.keys(tree)) {
        if (p.startsWith(spec) && !p.slice(spec.length).includes("/") && !hidden.has(p))
          entries.add(p);
      }
    } else if (spec in tree) entries.add(spec);
  }
  const lines = [...entries].map((p) => `${modes[p] ?? "100644"} blob 0123abc\t${quote(p)}`);
  return zero ? lines.map((l) => `${l}\0`).join("") : lines.join("\n");
};

const revParse = (args: string[]): string =>
  args[1] === "--show-toplevel"
    ? `${placement.top ?? process.cwd()}\n${placement.prefix}`
    : "basesha";
afterEach(() => {
  placement.top = undefined;
  placement.prefix = "";
});

// the refactor proof gate fingerprints the tree being pushed, to tell a plan
// that describes it from one taken before the agent went on editing. Stubbed so
// the gate's tests state the tree's identity outright instead of walking the
// repo's own fixtures to derive one.
const CURRENT_TREE = "fingerprint-of-the-pushed-tree";
vi.mock("#app/mcp/terraform/refactor/workspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/refactor/workspace")>();
  return {
    ...actual,
    readWorkingTree: vi.fn(() => []),
    workingTreeFingerprint: vi.fn(() => CURRENT_TREE),
    planTreeFingerprint: vi.fn(() => CURRENT_TREE),
  };
});
// the equivalence proof and the remediation re-scan are bound to the same tree identity
vi.mock("#app/mcp/terraform/treeFingerprint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/treeFingerprint")>();
  return { ...actual, proofTreeFingerprint: vi.fn(() => CURRENT_TREE) };
});
/** a recorded proof as the equivalence check records it: bound to the pushed tree */
const bound = <T extends object | undefined>(proof: T) =>
  proof && ({ tree_fingerprint: CURRENT_TREE, ...proof } as T);

import {
  assertHeadPushedThisRun,
  assertNoBlockedDestroy,
  assertNoForeignDialectIntroduced,
  assertNoLoosenedUpperBound,
  assertNoSecretsInDiff,
  assertNotAlreadyProposed,
  assertNoUncoveredRename,
  assertNoUnreviewedMajorBump,
  assertNoVendoredModuleEdits,
  assertRefactorEquivalence,
  assertRefactorProofExists,
  assertRemediationVerified,
  assertThirdPartyAdoptionOptIn,
  assertUnderOpenPrCaps,
  assertUnderPrCap,
  COST_OPTIMIZATION_MODE,
  changedFilesSinceRunStart,
  DEFAULT_ALLOWED_PATHS,
  DOCS_ALLOWED_PATHS,
  enforceCiPathBaseline,
  enforceProtectedPaths,
  enforceRemediationPaths,
  isEngineBranch,
  noteWeakenedLifecycleGuards,
  parseGitleaksReport,
  planDeferred,
  REFACTOR_MODE,
  REFRESH_REMEDIATION_MODE,
  REMEDIATE_AND_REFACTOR_MODE,
  REMEDIATE_MODE,
  recordRemediationPrOpened,
  resolveAllowedPaths,
  resolveProtectedPaths,
  runStartSha,
  scanDiffForSecrets,
  TERRATEST_ALLOWED_PATHS,
  UPDATE_DEPENDENCIES_MODE,
  withChangedFilesMemo,
} from "#app/mcp/guardrails";
import { operatorAllowsWorkflowPaths } from "#app/mcp/guardrails/paths";
import { requiredPrLabels } from "#app/mcp/guardrails/requiredLabels";
import type { ToolContext } from "#app/mcp/server";
import { gitBlobId, writeEmittedArtefact } from "#app/mcp/terraform/emittedArtefacts";
import type { ScanSession } from "#app/mcp/terraform/scanSession";
import { isUnfingerprintable, proofTreeFingerprint } from "#app/mcp/terraform/treeFingerprint";
import type { Concern } from "#app/scan/index";
import { pushedHeadKey } from "#app/toolState";
import { log } from "#app/utils/cli";
import { logReasonOf } from "#app/utils/refusal";

describe("isPathAllowed (default Terraform allow-list)", () => {
  const globs = [...DEFAULT_ALLOWED_PATHS];

  it("allows .tf and .tfvars at any depth", () => {
    expect(isPathAllowed("main.tf", globs)).toBe(true);
    expect(isPathAllowed("modules/net/vpc.tf", globs)).toBe(true);
    expect(isPathAllowed("envs/prod.tfvars", globs)).toBe(true);
  });

  it("rejects anything that isn't Terraform", () => {
    expect(isPathAllowed(".github/workflows/ci.yml", globs)).toBe(false);
    expect(isPathAllowed("src/index.ts", globs)).toBe(false);
    expect(isPathAllowed("README.md", globs)).toBe(false);
  });

  it("normalizes windows separators and leading ./", () => {
    expect(isPathAllowed("modules\\net\\vpc.tf", globs)).toBe(true);
    expect(isPathAllowed("./main.tf", globs)).toBe(true);
  });
});

describe("PR-cap guardrail is scoped to the Terraform-write modes", () => {
  // assertUnderPrCap / recordRemediationPrOpened only read toolState + payload
  // (no git / no I/O), so a minimal cast context exercises the mode gate.
  const ctx = (selectedMode: string | undefined, opened: number, maxPrs = 1) =>
    ({
      toolState: { selectedMode, remediationPrsOpened: opened },
      payload: { maxPrs },
    }) as unknown as ToolContext;

  it("throws at the cap for both Remediate and RefreshRemediation", () => {
    expect(() => assertUnderPrCap(ctx(REMEDIATE_MODE, 1))).toThrow(/PR limit reached/);
    expect(() => assertUnderPrCap(ctx(REFRESH_REMEDIATION_MODE, 1))).toThrow(/PR limit reached/);
  });

  it("allows opening up to the cap", () => {
    expect(() => assertUnderPrCap(ctx(REFRESH_REMEDIATION_MODE, 0))).not.toThrow();
    expect(() => assertUnderPrCap(ctx(REMEDIATE_MODE, 0))).not.toThrow();
  });

  it("never engages for non-guarded modes (Build/Review/etc.), even over cap", () => {
    expect(() => assertUnderPrCap(ctx("Build", 5))).not.toThrow();
    expect(() => assertUnderPrCap(ctx(undefined, 5))).not.toThrow();
  });

  it("only counts PRs for guarded modes", () => {
    const guarded = ctx(REFRESH_REMEDIATION_MODE, 0);
    recordRemediationPrOpened(guarded);
    expect(guarded.toolState.remediationPrsOpened).toBe(1);

    const unguarded = ctx("Build", 0);
    recordRemediationPrOpened(unguarded);
    expect(unguarded.toolState.remediationPrsOpened).toBe(0);
  });
});

const BASE = { repo: { id: 1 } };

describe("assertUnderOpenPrCaps (cross-run remediation-PR flood guard)", () => {
  // Faked octokit: `paginate` returns the OPEN PRs (concurrency check); a direct
  // `pulls.list` call returns the recently-created PRs (hourly check).
  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
  const makeCtx = (opts: {
    mode?: string;
    prConcurrentLimit?: number;
    prHourlyLimit?: number;
    openRefs?: string[];
    recent?: { ref: string; msAgo: number; fork?: boolean }[];
    /** open PRs raised from somebody's fork, on branches named like the engine's */
    forkRefs?: string[];
  }) => {
    const open = [
      ...(opts.openRefs ?? []).map((ref) => ({ head: { ref, repo: { id: 1 } }, base: BASE })),
      ...(opts.forkRefs ?? []).map((ref) => ({ head: { ref, repo: { id: 2 } }, base: BASE })),
    ];
    const recent = (opts.recent ?? []).map((r) => ({
      head: { ref: r.ref, repo: { id: r.fork ? 2 : 1 } },
      base: BASE,
      created_at: iso(r.msAgo),
    }));
    const paginate = vi.fn(async () => open);
    const list = vi.fn(async () => ({ data: recent }));
    const ctx = {
      toolState: { selectedMode: opts.mode ?? REMEDIATE_MODE },
      payload: {
        prConcurrentLimit: opts.prConcurrentLimit,
        prHourlyLimit: opts.prHourlyLimit,
      },
      repo: { owner: "octo", name: "repo" },
      octokit: { paginate, rest: { pulls: { list } } },
    } as unknown as ToolContext;
    return { ctx, paginate, list };
  };

  const remediate = (n: number) => Array.from({ length: n }, (_, i) => `remediate/group-${i}`);

  it("throws once the open remediation PRs reach the concurrency cap", async () => {
    const { ctx } = makeCtx({ prConcurrentLimit: 3, openRefs: remediate(3) });
    await expect(assertUnderOpenPrCaps(ctx)).rejects.toThrow(/Open remediation PR cap reached/);
  });

  it("allows opening while under the concurrency cap", async () => {
    const { ctx } = makeCtx({ prConcurrentLimit: 3, openRefs: remediate(2) });
    await expect(assertUnderOpenPrCaps(ctx)).resolves.toBeUndefined();
  });

  it("ignores non-engine open PRs (feature/dependabot branches)", async () => {
    const { ctx } = makeCtx({
      prConcurrentLimit: 3,
      openRefs: [...remediate(2), "feature/x", "dependabot/npm/y"],
    });
    // only the 2 engine branches count → under the cap of 3.
    await expect(assertUnderOpenPrCaps(ctx)).resolves.toBeUndefined();
  });

  it("counts every engine branch prefix towards the concurrency cap, not only remediate/", async () => {
    const { ctx } = makeCtx({
      prConcurrentLimit: 3,
      openRefs: ["remediate/a", "remediate-refactor/b", "arkwarden/refactor-c"],
    });
    await expect(assertUnderOpenPrCaps(ctx)).rejects.toThrow(/Open remediation PR cap reached/);
  });

  it("counts every engine branch prefix towards the hourly cap", async () => {
    const { ctx } = makeCtx({
      prConcurrentLimit: 0,
      prHourlyLimit: 2,
      recent: [
        { ref: "remediate-refactor/a", msAgo: 1000 },
        { ref: "arkwarden/refactor-b", msAgo: 2000 },
      ],
    });
    await expect(assertUnderOpenPrCaps(ctx)).rejects.toThrow(/Hourly remediation PR cap reached/);
  });

  it("does not count fork PRs on engine-named branches towards the concurrency cap", async () => {
    // anyone can open a PR from a fork on a branch called `remediate/x`; those are not ours
    const { ctx } = makeCtx({
      prConcurrentLimit: 3,
      openRefs: remediate(1),
      forkRefs: ["remediate/x1", "remediate/x2", "remediate/x3", "remediate/x4"],
    });
    await expect(assertUnderOpenPrCaps(ctx)).resolves.toBeUndefined();
  });

  it("does not count a PR whose head repository was deleted", async () => {
    const { ctx, paginate } = makeCtx({ prConcurrentLimit: 1 });
    paginate.mockResolvedValue([
      { head: { ref: "remediate/gone", repo: null }, base: BASE },
    ] as never);
    await expect(assertUnderOpenPrCaps(ctx)).resolves.toBeUndefined();
  });

  it("does not count fork PRs towards the hourly cap", async () => {
    const { ctx } = makeCtx({
      prHourlyLimit: 2,
      prConcurrentLimit: 0,
      recent: [
        { ref: "remediate/a", msAgo: 1000, fork: true },
        { ref: "remediate/b", msAgo: 2000, fork: true },
        { ref: "remediate/c", msAgo: 3000 },
      ],
    });
    await expect(assertUnderOpenPrCaps(ctx)).resolves.toBeUndefined();
  });

  it("defaults the concurrency cap to 10 when unset", async () => {
    const at10 = makeCtx({ openRefs: remediate(10) });
    await expect(assertUnderOpenPrCaps(at10.ctx)).rejects.toThrow(/cap is 10/);
    const at9 = makeCtx({ openRefs: remediate(9) });
    await expect(assertUnderOpenPrCaps(at9.ctx)).resolves.toBeUndefined();
  });

  it("treats concurrency cap 0 as unlimited (no GitHub call)", async () => {
    const { ctx, paginate } = makeCtx({
      prConcurrentLimit: 0,
      openRefs: remediate(50),
    });
    await expect(assertUnderOpenPrCaps(ctx)).resolves.toBeUndefined();
    expect(paginate).not.toHaveBeenCalled();
  });

  it("throws once the per-hour creation rate reaches the hourly cap", async () => {
    const { ctx } = makeCtx({
      prConcurrentLimit: 0,
      prHourlyLimit: 2,
      recent: [
        { ref: "remediate/a", msAgo: 5 * 60_000 },
        { ref: "remediate/b", msAgo: 20 * 60_000 },
      ],
    });
    await expect(assertUnderOpenPrCaps(ctx)).rejects.toThrow(/Hourly remediation PR cap reached/);
  });

  it("only counts remediation PRs created within the last hour", async () => {
    const { ctx } = makeCtx({
      prConcurrentLimit: 0,
      prHourlyLimit: 2,
      recent: [
        { ref: "remediate/a", msAgo: 5 * 60_000 }, // within the hour
        { ref: "remediate/b", msAgo: 90 * 60_000 }, // older than an hour → ignored
        { ref: "feature/x", msAgo: 1 * 60_000 }, // not remediation → ignored
      ],
    });
    await expect(assertUnderOpenPrCaps(ctx)).resolves.toBeUndefined();
  });

  it("is a no-op outside guarded modes even when over every cap", async () => {
    const { ctx, paginate, list } = makeCtx({
      mode: "Build",
      prConcurrentLimit: 1,
      prHourlyLimit: 1,
      openRefs: remediate(99),
    });
    await expect(assertUnderOpenPrCaps(ctx)).resolves.toBeUndefined();
    expect(paginate).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });
});

describe("assertHeadPushedThisRun (a PR presents only what this run pushed)", () => {
  const ctxOf = (mode: string | undefined, pushed?: [string, string][]) =>
    ({
      toolState: {
        selectedMode: mode,
        pushedHeads: pushed
          ? new Map(pushed.map(([b, sha]) => [pushedHeadKey(b), sha]))
          : undefined,
      },
    }) as unknown as Parameters<typeof assertHeadPushedThisRun>[0];

  it("passes the commit this run pushed to that branch", () => {
    expect(() =>
      assertHeadPushedThisRun(ctxOf(REFACTOR_MODE, [["feat", "abc"]]), "feat", "abc"),
    ).not.toThrow();
  });

  it("refuses another change's branch, adopted after this run's own push was rejected", () => {
    expect(() => assertHeadPushedThisRun(ctxOf(REFACTOR_MODE), "feat", "bee1f94")).toThrow(
      /pushed-head guardrail.*NEW branch name/s,
    );
  });

  it("refuses a head that moved after the push", () => {
    expect(() =>
      assertHeadPushedThisRun(ctxOf(REFACTOR_MODE, [["feat", "abc"]]), "feat", "def"),
    ).toThrow(/it pushed abc there/);
  });

  it("does not count a branch pushed to a fork as pushed to origin", () => {
    const ctx = {
      toolState: {
        selectedMode: REFACTOR_MODE,
        pushedHeads: new Map([[pushedHeadKey("feat", "https://github.com/fork/r.git"), "abc"]]),
      },
    } as unknown as Parameters<typeof assertHeadPushedThisRun>[0];
    expect(() => assertHeadPushedThisRun(ctx, "feat", "abc")).toThrow(/pushed-head guardrail/);
  });

  it("is a no-op outside the write modes", () => {
    expect(() => assertHeadPushedThisRun(ctxOf("Fix"), "feat", "def")).not.toThrow();
  });
});

describe("assertNotAlreadyProposed (one change, one open PR)", () => {
  // Faked octokit: `paginate` serves both the open-PR list (filtered by base, as
  // GitHub does) and each PR's file list.
  const makeCtx = (opts: {
    mode?: string;
    open?: { number: number; ref: string; base?: string; files: string[]; fork?: boolean }[];
    fail?: boolean;
    failFiles?: boolean;
  }) => {
    const open = opts.open ?? [];
    const list = vi.fn();
    const listFiles = vi.fn();
    const paginate = vi.fn(async (endpoint: unknown, params: Record<string, unknown>) => {
      if (opts.fail) throw new Error("HttpError: Bad credentials");
      if (endpoint === list) {
        return open
          .filter((pr) => (pr.base ?? "main") === params.base)
          .map((pr) => ({
            number: pr.number,
            head: { ref: pr.ref, repo: { id: pr.fork ? 2 : 1 } },
            base: BASE,
          }));
      }
      if (opts.failFiles) throw new Error("secondary rate limit");
      const pr = open.find((p) => p.number === params.pull_number);
      return (pr?.files ?? []).map((filename) => ({ filename }));
    });
    const ctx = {
      toolState: { selectedMode: opts.mode ?? REFACTOR_MODE },
      payload: {},
      repo: { owner: "octo", name: "repo" },
      octokit: { paginate, rest: { pulls: { list, listFiles } } },
    } as unknown as ToolContext;
    return { ctx, paginate };
  };
  const NEW = { branch: "arkwarden/refactor-dev-s3", base: "main", changed: ["env/dev/main.tf"] };

  it("refuses a second PR over a file an open one of this engine already changes", async () => {
    const { ctx } = makeCtx({
      open: [
        {
          number: 96,
          ref: "arkwarden/refactor-dev-data",
          files: ["env/dev/main.tf", "env/dev/moved.tf"],
        },
      ],
    });
    await expect(assertNotAlreadyProposed(ctx, NEW)).rejects.toThrow(
      /#96 \(`arkwarden\/refactor-dev-data`\) is already open against `main` and changes env\/dev\/main\.tf/,
    );
  });

  it("ignores a fork's PR on an engine-named branch, which neither blocks nor is fetched", async () => {
    const { ctx, paginate } = makeCtx({
      open: [{ number: 66, ref: "arkwarden/refactor-x", files: ["env/dev/main.tf"], fork: true }],
    });
    await expect(assertNotAlreadyProposed(ctx, NEW)).resolves.toBeUndefined();
    // only the open-PR listing: no file listing was paid for the fork's PR
    expect(paginate).toHaveBeenCalledTimes(1);
  });

  it("keeps a real duplicate in the compared window however many newer fork PRs there are", async () => {
    const forks = Array.from({ length: 40 }, (_, i) => ({
      number: 100 + i,
      ref: `arkwarden/spam-${i}`,
      files: [],
      fork: true,
    }));
    const { ctx } = makeCtx({
      open: [
        ...forks,
        { number: 5, ref: "arkwarden/refactor-dev-data", files: ["env/dev/main.tf"] },
      ],
    });
    await expect(assertNotAlreadyProposed(ctx, NEW)).rejects.toThrow(/#5 /);
  });

  it("fails closed when more open PRs than the compared window could hide an overlap", async () => {
    const engine = Array.from({ length: 31 }, (_, i) => ({
      number: 200 - i,
      ref: `arkwarden/refactor-other-${i}`,
      files: i === 30 ? ["env/dev/main.tf"] : ["elsewhere.tf"],
    }));
    const { ctx } = makeCtx({ open: engine });
    await expect(assertNotAlreadyProposed(ctx, NEW)).rejects.toThrow(
      /31 open .* PRs.*cannot be checked|too many open/i,
    );
    // an overlap inside the window is still named
    const { ctx: ctx2 } = makeCtx({
      open: [{ ...engine[0]!, files: ["env/dev/main.tf"] }, ...engine.slice(1)],
    });
    await expect(assertNotAlreadyProposed(ctx2, NEW)).rejects.toThrow(/#200 /);
  });

  it("allows a change to other files, a PR against another base, and an update of its own PR", async () => {
    const { ctx } = makeCtx({
      open: [
        { number: 1, ref: "arkwarden/refactor-prod", files: ["env/prod/main.tf"] },
        { number: 2, ref: "arkwarden/refactor-x", base: "release", files: ["env/dev/main.tf"] },
        { number: 3, ref: NEW.branch, files: ["env/dev/main.tf"] },
      ],
    });
    await expect(assertNotAlreadyProposed(ctx, NEW)).resolves.toBeUndefined();
  });

  it("ignores PRs people opened from their own branches", async () => {
    const { ctx } = makeCtx({
      open: [{ number: 7, ref: "feature/dev-bucket", files: ["env/dev/main.tf"] }],
    });
    await expect(assertNotAlreadyProposed(ctx, NEW)).resolves.toBeUndefined();
  });

  it("counts a remediation PR on the same file — the two would conflict", async () => {
    const { ctx } = makeCtx({
      mode: UPDATE_DEPENDENCIES_MODE,
      open: [{ number: 4, ref: "remediate/s3-encryption", files: ["env/dev/main.tf"] }],
    });
    await expect(assertNotAlreadyProposed(ctx, NEW)).rejects.toThrow(/#4/);
  });

  it("engages for CostOptimization, which names a fresh branch per opportunity too", async () => {
    const { ctx } = makeCtx({
      mode: COST_OPTIMIZATION_MODE,
      open: [{ number: 5, ref: "arkwarden/cost-dev-rds", files: ["env/dev/main.tf"] }],
    });
    await expect(
      assertNotAlreadyProposed(ctx, { ...NEW, branch: "arkwarden/cost-dev-nat" }),
    ).rejects.toThrow(/#5/);
  });

  it("holds a second Remediate concern in the same file until the first PR is merged", async () => {
    const { ctx } = makeCtx({
      mode: REMEDIATE_MODE,
      open: [{ number: 5, ref: "remediate/s3-encryption", files: ["env/dev/main.tf"] }],
    });
    await expect(
      assertNotAlreadyProposed(ctx, { ...NEW, branch: "remediate/s3-versioning" }),
    ).rejects.toThrow(/#5 /);
  });

  it("lets a Remediate concern in another file open its PR alongside", async () => {
    const { ctx } = makeCtx({
      mode: REMEDIATE_MODE,
      open: [{ number: 5, ref: "remediate/s3-encryption", files: ["env/prod/main.tf"] }],
    });
    await expect(
      assertNotAlreadyProposed(ctx, { ...NEW, branch: "remediate/s3-versioning" }),
    ).resolves.toBeUndefined();
  });

  it("does not hold a Remediate re-run of the same concern back: it is that PR's own branch", async () => {
    const { ctx } = makeCtx({
      mode: REMEDIATE_MODE,
      open: [{ number: 5, ref: "remediate/s3-encryption", files: ["env/dev/main.tf"] }],
    });
    await expect(
      assertNotAlreadyProposed(ctx, { ...NEW, branch: "remediate/s3-encryption" }),
    ).resolves.toBeUndefined();
  });

  it("does not hold Remediate back for a person's PR over the same file", async () => {
    const { ctx } = makeCtx({
      mode: REMEDIATE_MODE,
      open: [{ number: 5, ref: "feature/dev-bucket", files: ["env/dev/main.tf"] }],
    });
    await expect(
      assertNotAlreadyProposed(ctx, { ...NEW, branch: "remediate/s3-versioning" }),
    ).resolves.toBeUndefined();
  });

  it("fails closed, surfacing the error, when GitHub cannot be asked", async () => {
    const { ctx } = makeCtx({ fail: true });
    await expect(assertNotAlreadyProposed(ctx, NEW)).rejects.toThrow(
      /open PR guardrail.*could not check whether an open PR already changes these files.*no PR was opened/s,
    );
  });

  it("fails closed too when one open PR's files cannot be read", async () => {
    const { ctx } = makeCtx({
      open: [{ number: 5, ref: "remediate/other", files: ["env/dev/main.tf"] }],
      failFiles: true,
    });
    await expect(assertNotAlreadyProposed(ctx, NEW)).rejects.toThrow(/secondary rate limit/);
  });
});

describe("destroy-block guardrail (never delete/replace a stateful resource)", () => {
  // assertNoBlockedDestroy reads only toolState.plannedDestroy + payload.allowReplace.
  const ctx = (
    selectedMode: string | undefined,
    plannedDestroy: ScanSession["plannedDestroy"],
    allowReplace?: string[],
    lastPlanFingerprint: string | undefined = undefined,
  ) =>
    ({
      toolState: { selectedMode, scanSession: { plannedDestroy, lastPlanFingerprint } },
      payload: { allowReplace },
    }) as unknown as ToolContext;

  const statefulDestroy = {
    stateful: [
      {
        address: "aws_db_instance.main",
        action: "delete",
        type: "aws_db_instance",
      },
    ],
    ephemeral: [],
  };

  it("blocks a push that would destroy/replace a stateful resource", () => {
    expect(() => assertNoBlockedDestroy(ctx(REMEDIATE_MODE, statefulDestroy))).toThrow(
      /DESTROY or REPLACE 1 stateful/,
    );
    expect(() => assertNoBlockedDestroy(ctx(REFRESH_REMEDIATION_MODE, statefulDestroy))).toThrow(
      /aws_db_instance\.main/,
    );
  });

  it("allows the destroy when the operator opted in via allow_replace (address, glob, or *)", () => {
    expect(() =>
      assertNoBlockedDestroy(
        ctx(REMEDIATE_MODE, statefulDestroy, ["aws_db_instance.main"], CURRENT_TREE),
      ),
    ).not.toThrow();
    expect(() =>
      assertNoBlockedDestroy(
        ctx(REMEDIATE_MODE, statefulDestroy, ["aws_db_instance.*"], CURRENT_TREE),
      ),
    ).not.toThrow();
    expect(() =>
      assertNoBlockedDestroy(ctx(REMEDIATE_MODE, statefulDestroy, ["*"], CURRENT_TREE)),
    ).not.toThrow();
  });

  it("never engages for ephemeral-only destroys (recreatable resources) of the pushed tree", () => {
    const ephemeralOnly = {
      stateful: [],
      ephemeral: [
        {
          address: "aws_instance.web",
          action: "replace",
          type: "aws_instance",
        },
      ],
    };
    expect(() =>
      assertNoBlockedDestroy(ctx(REMEDIATE_MODE, ephemeralOnly, undefined, CURRENT_TREE)),
    ).not.toThrow();
  });

  it("refuses a plan verdict taken of an earlier tree than the one being pushed", () => {
    const clean = { stateful: [], ephemeral: [] };
    // plan a benign edit, keep editing, push: the clean verdict is about the old tree.
    expect(() =>
      assertNoBlockedDestroy(
        ctx(REMEDIATE_MODE, clean, undefined, "fingerprint-of-an-earlier-tree"),
      ),
    ).toThrow(/earlier tree than the one being pushed/);
    // no recorded fingerprint fails closed, like the refactor proof gate.
    expect(() => assertNoBlockedDestroy(ctx(REMEDIATE_MODE, clean))).toThrow(/earlier tree/);
    expect(() =>
      assertNoBlockedDestroy(ctx(REMEDIATE_MODE, clean, undefined, CURRENT_TREE)),
    ).not.toThrow();
  });

  describe("with no plan, the diff itself is the evidence", () => {
    // a mode other than a regular file for a path at the base ref (symlink 120000, submodule 160000)
    const treeModes: Record<string, string> = {};
    afterEach(() => {
      for (const key of Object.keys(treeModes)) delete treeModes[key];
    });
    const withTrees = (base: Record<string, string>, head: Record<string, string>) =>
      shellMock.mockImplementation((_bin: string, args: string[]) => {
        if (args[0] === "rev-parse") return revParse(args);
        if (args[0] === "diff") return `${Object.keys({ ...base, ...head }).join("\n")}\n`;
        // a literal pathspec or none: a whole directory read, as the gate takes it to see the
        // `.tofu` twins
        const named = args.includes("--") && !args.at(-1)?.startsWith(":(literal)");
        if (args.includes("-z") && !named) {
          return lsTreeAnswer(args, args.includes("basesha") ? base : head, treeModes);
        }
        if (args.includes("ls-tree")) {
          // `git ls-tree -z --full-tree <ref> -- <path>`: a path with a trailing slash lists the
          // directory's immediate children, one without it names the entry itself
          const target = args[args.length - 1] ?? "";
          const line = (mode: string, type: string, path: string) =>
            `${mode} ${type} 0123abc\t${path}`;
          if (target.endsWith("/")) {
            return Object.keys(base)
              .filter((p) => p.startsWith(target) && !p.slice(target.length).includes("/"))
              .map((p) => line(treeModes[p] ?? "100644", "blob", p))
              .join("\0");
          }
          if (treeModes[target]) return line(treeModes[target], "commit", target);
          return Object.keys(base).some((p) => p.startsWith(`${target}/`))
            ? line("040000", "tree", target)
            : "";
        }
        const spec = args[1] ?? "";
        const ref = spec.slice(0, spec.indexOf(":"));
        const path = spec.slice(spec.indexOf(":") + 1);
        return (ref === "basesha" ? base : head)[path] ?? "";
      });
    const gitCtx = (allowReplace?: string[]) =>
      ({
        toolState: {
          selectedMode: REMEDIATE_MODE,
          initialHead: { kind: "branch", name: "main" },
          scanSession: {},
        },
        payload: { allowReplace },
      }) as unknown as ToolContext;
    const DB = 'resource "aws_db_instance" "main" {\n  engine = "postgres"\n}';
    const SG = 'resource "aws_security_group" "web" {\n  name = "x"\n}';

    describe("a plan a credentials job handed over, once the tree has moved on", () => {
      const handedOver = (fingerprint: string | undefined) =>
        ({
          toolState: {
            selectedMode: REMEDIATE_MODE,
            initialHead: { kind: "branch", name: "main" },
            scanSession: {
              lastPlanFromBundle: true,
              plannedDestroy: statefulDestroy,
              lastPlanFingerprint: fingerprint,
            },
          },
          payload: { allowReplace: [] },
        }) as unknown as ToolContext;

      it("is no longer evidence: its stateful verdict is dropped and the diff answers", () => {
        withTrees({ "sg.tf": SG }, { "sg.tf": SG });
        // the agent fixed what the plan flagged and edited since; it cannot re-plan in this job
        expect(() =>
          assertNoBlockedDestroy(handedOver("fingerprint-of-an-earlier-tree")),
        ).not.toThrow();
      });

      it("still blocks a stateful block the diff removes", () => {
        withTrees({ "db.tf": DB }, { "db.tf": "" });
        expect(() => assertNoBlockedDestroy(handedOver("fingerprint-of-an-earlier-tree"))).toThrow(
          /aws_db_instance\.main/,
        );
      });

      it("keeps standing when the tree is the one the plan described", () => {
        expect(() => assertNoBlockedDestroy(handedOver(CURRENT_TREE))).toThrow(
          /DESTROY or REPLACE 1 stateful/,
        );
      });
    });

    describe("planDeferred (a pull request with no plan of its tree opens as a draft)", () => {
      const ctxOf = (mode: string | undefined, fingerprint: string | undefined) =>
        ({
          toolState: { selectedMode: mode, scanSession: { lastPlanFingerprint: fingerprint } },
          payload: {},
        }) as unknown as ToolContext;

      it("is deferred in a guarded mode that took no plan, or one of an earlier tree", () => {
        expect(planDeferred(ctxOf(REMEDIATE_MODE, undefined))).toBe(true);
        expect(planDeferred(ctxOf(REMEDIATE_MODE, "fingerprint-of-an-earlier-tree"))).toBe(true);
      });

      it("is not deferred when a plan describes the tree being shipped", () => {
        expect(planDeferred(ctxOf(REMEDIATE_MODE, CURRENT_TREE))).toBe(false);
      });

      it("is not deferred in a mode the guardrails do not bind", () => {
        expect(planDeferred(ctxOf("TerraformCodeReview", undefined))).toBe(false);
      });
    });

    it("refuses deleting a stateful resource block", () => {
      withTrees({ "db.tf": DB, "sg.tf": SG }, { "db.tf": "", "sg.tf": SG });
      expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
    });

    it("allows it with allow_replace, and ignores non-stateful removals", () => {
      withTrees({ "db.tf": DB }, { "db.tf": "" });
      expect(() => assertNoBlockedDestroy(gitCtx(["aws_db_instance.main"]))).not.toThrow();
      withTrees({ "sg.tf": SG }, { "sg.tf": "" });
      expect(() => assertNoBlockedDestroy(gitCtx())).not.toThrow();
    });

    describe("what the reader cannot see", () => {
      it("sees a resource commented out, in a block comment or in a heredoc, as removed", () => {
        withTrees({ "db.tf": DB }, { "db.tf": `/*\n${DB}\n*/` });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
        withTrees({ "db.tf": DB }, { "db.tf": `locals {\n  t = <<EOT\n${DB}\nEOT\n}` });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
        withTrees({ "db.tf": DB }, { "db.tf": `# ${DB.replace(/\n/g, "\n# ")}` });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
      });

      it("sees a block that opens right after a comment on its line", () => {
        const head = `/* keep */ ${DB}`;
        withTrees({ "db.tf": head }, { "db.tf": "" });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
      });

      it("does not credit a commented-out moved block", () => {
        const head = `${SG}\n/*\nmoved {\n  from = aws_db_instance.main\n  to = aws_db_instance.other\n}\n*/\n${DB.replace("main", "other")}`;
        withTrees({ "db.tf": DB, "sg.tf": SG }, { "db.tf": head, "sg.tf": SG });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
      });

      it("treats an added override file naming a stateful resource as a possible destroy", () => {
        const override = 'resource "aws_db_instance" "main" {\n  count = 0\n}';
        withTrees({ "db.tf": DB }, { "db.tf": DB, "override.tf": override });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/override\.tf/);
        withTrees({ "db.tf": DB }, { "db.tf": DB, "x_override.tf": override });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/x_override\.tf/);
        withTrees({ "db.tf": DB }, { "db.tf": DB, "override.tf": override });
        expect(() => assertNoBlockedDestroy(gitCtx(["aws_db_instance.main"]))).not.toThrow();
      });

      it("treats an override file emptying a module call as a possible destroy", () => {
        withTrees(
          { "main.tf": 'module "db" {\n  source = "./modules/db"\n}' },
          {
            "main.tf": 'module "db" {\n  source = "./modules/db"\n}',
            "override.tf": 'module "db" {\n  count = 0\n}',
          },
        );
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/module\.db/);
      });

      it("treats a symlink at a changed .tf path as a hard stop: git hands over the link, not the file", () => {
        // a symlinked override file: its text is the link's target path, which declares nothing
        treeModes["override.tf"] = "120000";
        withTrees({ "db.tf": DB }, { "db.tf": DB, "override.tf": "../elsewhere/override.tf" });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/override\.tf \(a symlink/);
        // an existing symlinked .tf retargeted: the same file name, a different file
        delete treeModes["override.tf"];
        treeModes["db.tf"] = "120000";
        withTrees({ "db.tf": "real/db.tf" }, { "db.tf": "other/db.tf" });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/db\.tf \(a symlink/);
        // allow_replace naming the path lets it through, as for an unreadable file
        expect(() => assertNoBlockedDestroy(gitCtx(["db.tf"]))).not.toThrow();
        delete treeModes["db.tf"];
      });

      it("ignores an override file that names nothing stateful", () => {
        withTrees(
          { "sg.tf": SG },
          { "sg.tf": SG, "override.tf": SG.replace("{\n", "{\n  count = 0\n") },
        );
        expect(() => assertNoBlockedDestroy(gitCtx())).not.toThrow();
      });

      it("fails closed on a changed file whose braces do not pair", () => {
        withTrees({ "db.tf": DB }, { "db.tf": `${DB}\nresource "aws_s3_bucket" "b" {\n` });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/db\.tf.*confidence/);
        withTrees({ "db.tf": DB }, { "db.tf": `${DB}\nresource "aws_s3_bucket" "b" {\n` });
        expect(() => assertNoBlockedDestroy(gitCtx(["db.tf"]))).not.toThrow();
      });
    });

    it("refuses a stateful resource emptied by a `count` that follows a comment", () => {
      const off = DB.replace("  engine", "  /* off */ count = 0\n  engine");
      withTrees({ "main.tf": DB }, { "main.tf": off });
      expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
    });

    it("refuses a `.tofu` file that hides a stateful resource from OpenTofu", () => {
      withTrees({ "main.tf": DB }, { "main.tf": DB, "main.tofu": SG });
      expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
    });

    it("lets a `.tofu` file through that still declares what its `.tf` twin does", () => {
      withTrees({ "main.tf": DB }, { "main.tf": DB, "main.tofu": DB });
      expect(() => assertNoBlockedDestroy(gitCtx())).not.toThrow();
    });

    describe("a `.tf.json` file is read like HCL", () => {
      const jsonDb = (extra: Record<string, unknown> = {}) =>
        JSON.stringify({
          resource: { aws_db_instance: { main: { engine: "postgres", ...extra } } },
        });

      it("sees a stateful resource removed from it", () => {
        withTrees({ "cdk.tf.json": jsonDb() }, { "cdk.tf.json": "{}" });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
      });

      it("sees a count that shrinks", () => {
        withTrees({ "cdk.tf.json": jsonDb({ count: 3 }) }, { "cdk.tf.json": jsonDb({ count: 1 }) });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
      });

      it("leaves an unchanged resource alone", () => {
        withTrees({ "cdk.tf.json": jsonDb({ count: 3 }) }, { "cdk.tf.json": jsonDb({ count: 3 }) });
        expect(() => assertNoBlockedDestroy(gitCtx())).not.toThrow();
      });

      it("fails closed on a changed file it cannot read", () => {
        withTrees({ "cdk.tf.json": jsonDb() }, { "cdk.tf.json": "{ oops" });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/cdk\.tf\.json.*confidence/);
      });
    });

    describe("a removed or emptied module call may destroy what the module holds", () => {
      const LOCAL = 'module "db" {\n  source = "./modules/db"\n}';
      const REGISTRY =
        'module "db" {\n  source = "terraform-aws-modules/rds/aws"\n  version = "6.0.0"\n}';
      // the head tree keeps every file the change does not touch
      const onTrees = (base: Record<string, string>, change: Record<string, string>) =>
        withTrees(base, { ...base, ...change });
      const withCount = (call: string, body: string) => call.replace("{\n", `{\n  ${body}\n`);
      const refusedModule = () =>
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/module\.db/);

      it("refuses deleting a call to a local module that holds a stateful resource", () => {
        onTrees({ "main.tf": LOCAL, "modules/db/main.tf": DB }, { "main.tf": "" });
        refusedModule();
      });

      it("refuses count = 0 added to such a call", () => {
        onTrees(
          { "main.tf": LOCAL, "modules/db/main.tf": DB },
          { "main.tf": withCount(LOCAL, "count = 0") },
        );
        refusedModule();
      });

      it("refuses an unverifiable (registry) module removed, and a local one wrapping a registry module", () => {
        onTrees({ "main.tf": REGISTRY }, { "main.tf": "" });
        refusedModule();
        onTrees({ "main.tf": LOCAL, "modules/db/main.tf": REGISTRY }, { "main.tf": "" });
        refusedModule();
      });

      it("follows a nested local module", () => {
        const inner = 'module "inner" {\n  source = "./inner"\n}';
        onTrees(
          { "main.tf": LOCAL, "modules/db/main.tf": inner, "modules/db/inner/main.tf": DB },
          { "main.tf": "" },
        );
        refusedModule();
      });

      it("allows removing a local module that holds nothing stateful", () => {
        onTrees({ "main.tf": LOCAL, "modules/db/main.tf": SG }, { "main.tf": "" });
        expect(() => assertNoBlockedDestroy(gitCtx())).not.toThrow();
      });

      it("is excused by allow_replace naming the module, or by a positive count", () => {
        onTrees({ "main.tf": LOCAL, "modules/db/main.tf": DB }, { "main.tf": "" });
        expect(() => assertNoBlockedDestroy(gitCtx(["module.db"]))).not.toThrow();
        onTrees(
          { "main.tf": LOCAL, "modules/db/main.tf": DB },
          { "main.tf": withCount(LOCAL, "count = 2") },
        );
        expect(() => assertNoBlockedDestroy(gitCtx())).not.toThrow();
      });

      it("is excused by a moved block this run added for the call, when its target is declared", () => {
        const renamed = LOCAL.replace('"db"', '"database"');
        const moved = "moved {\n  from = module.db\n  to   = module.database\n}";
        onTrees(
          { "main.tf": LOCAL, "modules/db/main.tf": DB },
          { "main.tf": `${renamed}\n${moved}` },
        );
        expect(() => assertNoBlockedDestroy(gitCtx())).not.toThrow();
        // a rename with no moved block is a destroy and a create
        onTrees({ "main.tf": LOCAL, "modules/db/main.tf": DB }, { "main.tf": renamed });
        refusedModule();
      });

      it("treats a call whose source changed as a replacement of what the old module held", () => {
        const other = LOCAL.replace("./modules/db", "./modules/db-v2");
        onTrees(
          { "main.tf": LOCAL, "modules/db/main.tf": DB, "modules/db-v2/main.tf": DB },
          { "main.tf": other },
        );
        refusedModule();
        const regOther = REGISTRY.replace("rds/aws", "rds-aurora/aws");
        onTrees({ "main.tf": REGISTRY }, { "main.tf": regOther });
        refusedModule();
        // allow_replace excuses it
        expect(() => assertNoBlockedDestroy(gitCtx(["module.db"]))).not.toThrow();
      });

      it("does not read a version or git ref bump of the same module as a replacement", () => {
        onTrees({ "main.tf": REGISTRY }, { "main.tf": REGISTRY.replace("6.0.0", "6.1.0") });
        expect(() => assertNoBlockedDestroy(gitCtx())).not.toThrow();
        const git = (ref: string) =>
          `module "db" {\n  source = "git::https://example.com/org/db.git?ref=${ref}"\n}`;
        onTrees({ "main.tf": git("v1.0.0") }, { "main.tf": git("v1.1.0") });
        expect(() => assertNoBlockedDestroy(gitCtx())).not.toThrow();
      });

      it("refuses a moved block to a call with another source", () => {
        const renamed = LOCAL.replace('"db"', '"database"').replace(
          "./modules/db",
          "./modules/other",
        );
        const moved = "moved {\n  from = module.db\n  to   = module.database\n}";
        onTrees(
          { "main.tf": LOCAL, "modules/db/main.tf": DB, "modules/other/main.tf": SG },
          { "main.tf": `${renamed}\n${moved}` },
        );
        refusedModule();
      });

      describe("fails closed when the module cannot be fully read", () => {
        it("refuses a module directory with no .tf files (missing, or not in the base tree)", () => {
          onTrees({ "main.tf": LOCAL }, { "main.tf": "" });
          refusedModule();
        });

        it("refuses a symlinked .tf file, a symlinked or submodule module directory", () => {
          treeModes["modules/db/extra.tf"] = "120000";
          onTrees(
            { "main.tf": LOCAL, "modules/db/main.tf": SG, "modules/db/extra.tf": "../real.tf" },
            { "main.tf": "" },
          );
          refusedModule();
          delete treeModes["modules/db/extra.tf"];
          treeModes["modules/db"] = "120000";
          onTrees({ "main.tf": LOCAL, "modules/db/main.tf": SG }, { "main.tf": "" });
          refusedModule();
          treeModes["modules/db"] = "160000";
          onTrees({ "main.tf": LOCAL, "modules/db/main.tf": SG }, { "main.tf": "" });
          refusedModule();
        });

        it("refuses a module that carries .tf.json files", () => {
          onTrees(
            { "main.tf": LOCAL, "modules/db/main.tf": SG, "modules/db/db.tf.json": "{}" },
            { "main.tf": "" },
          );
          refusedModule();
        });

        it.each([
          ["a Windows drive", "C:/work/modules/db"],
          ["backslashes", ".\\modules\\db"],
          ["a path outside the repository", "../../elsewhere"],
        ])("refuses a source with %s", (_label, source) => {
          onTrees({ "main.tf": `module "db" {\n  source = "${source}"\n}` }, { "main.tf": "" });
          refusedModule();
        });
      });

      it("leaves an unchanged call alone", () => {
        onTrees(
          { "main.tf": withCount(LOCAL, "count = 0"), "modules/db/main.tf": DB },
          { "main.tf": withCount(LOCAL, "count = 0") },
        );
        expect(() => assertNoBlockedDestroy(gitCtx())).not.toThrow();
      });
    });

    describe("a block left in place with a count or for_each not provably one or more is a possible removal", () => {
      const withBody = (extra: string) => DB.replace("{\n", `{\n  ${extra}\n`);
      const refused = (head: string, base = DB) => {
        withTrees({ "db.tf": base }, { "db.tf": head });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
      };
      const allowed = (head: string, base = DB) => {
        withTrees({ "db.tf": base }, { "db.tf": head });
        expect(() => assertNoBlockedDestroy(gitCtx())).not.toThrow();
      };

      it.each([
        ["a literal zero", "count = 0"],
        ["a quoted zero", 'count = "0"'],
        ["arithmetic", "count = 1 - 1"],
        ["a conditional on a variable", "count = var.on ? 1 : 0"],
        ["a conditional on a literal", "count = false ? 1 : 0"],
        ["a zero with a trailing comment", "count = 0 # off for now"],
        ["an empty map", "for_each = {}"],
        ["an empty set, spaced and commented", "for_each = toset( [ ] ) # none"],
        ["a reference", "for_each = local.databases"],
        ["a reference to an empty local", "for_each = local.none"],
      ])("refuses %s added to a block that had none", (_label, body) => {
        refused(withBody(body));
      });

      it("refuses a changed expression, including one that replaces a variable", () => {
        refused(withBody("count = 0"), withBody("count = var.enabled ? 1 : 0"));
        refused(withBody("count = var.n"), withBody("count = 2"));
        refused(withBody("for_each = {}"), withBody('for_each = { a = "x" }'));
      });

      it.each([
        ["a positive literal", "count = 2"],
        ["a quoted positive literal", 'count = "1"'],
        ["a positive literal with a comment", "count = 1 # one"],
        ["a non-empty literal list", 'for_each = toset(["a", "b"])'],
      ])("accepts %s added to a block that had none", (_label, body) => {
        allowed(withBody(body));
      });

      it.each([
        ["a smaller count", "count = 3", "count = 1"],
        ["a count dropped", "count = 2", ""],
        ["a for_each dropped", 'for_each = toset(["a"])', ""],
        ["a for_each key swapped", 'for_each = toset(["a"])', 'for_each = toset(["b"])'],
        ["a for_each key removed", 'for_each = toset(["a", "b"])', 'for_each = toset(["a"])'],
        ["a count turned into a for_each", "count = 1", 'for_each = toset(["a"])'],
        ["a literal count turned into a reference", "count = 2", "count = var.n"],
      ])("refuses %s on a block that already repeated", (_label, was, now) => {
        refused(withBody(now), withBody(was));
      });

      it.each([
        ["a larger count", "count = 1", "count = 3"],
        [
          "a for_each that keeps every key",
          'for_each = toset(["a"])',
          'for_each = toset(["a", "b"])',
        ],
      ])("accepts %s", (_label, was, now) => {
        allowed(withBody(now), withBody(was));
      });

      it("leaves an unchanged expression alone, whatever it says", () => {
        allowed(withBody("count = 0"), withBody("count = 0"));
        allowed(withBody("count = var.on ? 1 : 0"), withBody("count = var.on ? 1 : 0"));
        allowed(withBody("for_each = local.databases"), withBody("for_each = local.databases"));
        allowed(withBody("count = 2"), withBody("count = 1"));
      });

      it("is excused by allow_replace", () => {
        withTrees({ "db.tf": DB }, { "db.tf": withBody("count = 0") });
        expect(() => assertNoBlockedDestroy(gitCtx(["aws_db_instance.main"]))).not.toThrow();
      });

      it("ignores a non-stateful block", () => {
        withTrees({ "sg.tf": SG }, { "sg.tf": SG.replace("{\n", "{\n  count = 0\n") });
        expect(() => assertNoBlockedDestroy(gitCtx())).not.toThrow();
      });
    });

    describe("a `moved {}` block covers the removal only when it is this run's and lands", () => {
      const MOVED =
        "moved {\n  from = aws_db_instance.main\n  to   = module.db.aws_db_instance.main\n}";
      const MODULE_CALL = 'module "db" {\n  source = "./modules/db"\n}';
      let root: string;
      let cwd: ReturnType<typeof vi.spyOn>;
      beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), "moved-target-"));
        cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
      });
      afterEach(() => {
        cwd.mockRestore();
        rmSync(root, { recursive: true, force: true });
      });
      const onDisk = (files: Record<string, string>) => {
        for (const [rel, text] of Object.entries(files)) {
          mkdirSync(join(root, rel, ".."), { recursive: true });
          writeFileSync(join(root, rel), text);
        }
      };

      it("accepts a block this run added whose target resolves in the pushed tree", () => {
        onDisk({ "main.tf": MODULE_CALL, "modules/db/main.tf": DB });
        withTrees(
          { "db.tf": DB },
          { "db.tf": MOVED, "main.tf": MODULE_CALL, "modules/db/main.tf": DB },
        );
        expect(() => assertNoBlockedDestroy(gitCtx())).not.toThrow();
      });

      it("resolves the target against the repository root when the working directory is a subdirectory", () => {
        onDisk({ "infra/main.tf": MODULE_CALL, "infra/modules/db/main.tf": DB });
        cwd.mockReturnValue(join(root, "infra"));
        placement.top = root;
        placement.prefix = "infra";
        withTrees(
          { "infra/db.tf": DB },
          {
            "infra/db.tf": MOVED,
            "infra/main.tf": MODULE_CALL,
            "infra/modules/db/main.tf": DB,
          },
        );
        expect(() => assertNoBlockedDestroy(gitCtx())).not.toThrow();
      });

      it("refuses a module-prefixed `from` as cover for a top-level removal", () => {
        const nested =
          "moved {\n  from = module.x.aws_db_instance.main\n  to   = module.db.aws_db_instance.main\n}";
        onDisk({ "main.tf": MODULE_CALL, "modules/db/main.tf": DB });
        withTrees(
          { "db.tf": DB },
          { "db.tf": nested, "main.tf": MODULE_CALL, "modules/db/main.tf": DB },
        );
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
      });

      it("accepts an exact top-level `from` with an indexed instance", () => {
        const indexed = MOVED.replace(
          "from = aws_db_instance.main",
          "from = aws_db_instance.main[0]",
        );
        onDisk({ "main.tf": MODULE_CALL, "modules/db/main.tf": DB });
        withTrees(
          { "db.tf": DB },
          { "db.tf": indexed, "main.tf": MODULE_CALL, "modules/db/main.tf": DB },
        );
        expect(() => assertNoBlockedDestroy(gitCtx())).not.toThrow();
      });

      it("refuses a module-prefixed `to` that does not resolve", () => {
        onDisk({ "main.tf": MODULE_CALL, "modules/db/main.tf": DB });
        withTrees(
          { "db.tf": DB },
          {
            "db.tf": MOVED.replace("module.db.", "module.nope.module.db."),
            "main.tf": MODULE_CALL,
            "modules/db/main.tf": DB,
          },
        );
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
      });

      it("refuses a block the base already carried", () => {
        onDisk({ "main.tf": MODULE_CALL, "modules/db/main.tf": DB });
        withTrees({ "db.tf": `${DB}\n${MOVED}` }, { "db.tf": MOVED });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
      });

      it("refuses a block whose target module call does not exist", () => {
        onDisk({ "main.tf": "" });
        withTrees({ "db.tf": DB }, { "db.tf": MOVED });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
      });

      it("refuses a block whose target module does not declare the resource", () => {
        onDisk({ "main.tf": MODULE_CALL, "modules/db/main.tf": SG });
        withTrees({ "db.tf": DB }, { "db.tf": MOVED });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
      });

      it("refuses a block whose target is a registry module it cannot read", () => {
        onDisk({ "main.tf": 'module "db" {\n  source = "terraform-aws-modules/rds/aws"\n}' });
        withTrees({ "db.tf": DB }, { "db.tf": MOVED });
        expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
      });

      describe("a same-type block added beside the removal is not a cover", () => {
        const RENAMED = DB.replace('"main"', '"primary"');
        const MOVED_LOCAL =
          "moved {\n  from = aws_db_instance.main\n  to   = aws_db_instance.primary\n}";

        it("refuses a remove-and-add rename that declares no `moved {}` block", () => {
          onDisk({ "db.tf": RENAMED });
          withTrees({ "db.tf": DB }, { "db.tf": RENAMED });
          expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
        });

        it("accepts the rename when this run's `moved {}` block lands on the new block", () => {
          onDisk({ "db.tf": `${RENAMED}\n${MOVED_LOCAL}` });
          withTrees({ "db.tf": DB }, { "db.tf": `${RENAMED}\n${MOVED_LOCAL}` });
          expect(() => assertNoBlockedDestroy(gitCtx())).not.toThrow();
        });

        it("refuses a `moved {}` block whose target does not exist", () => {
          onDisk({ "db.tf": RENAMED });
          withTrees(
            { "db.tf": DB },
            { "db.tf": `${RENAMED}\n${MOVED_LOCAL.replace("primary", "ghost")}` },
          );
          expect(() => assertNoBlockedDestroy(gitCtx())).toThrow(/aws_db_instance\.main/);
        });

        it("accepts the rename when allow_replace names it", () => {
          onDisk({ "db.tf": RENAMED });
          withTrees({ "db.tf": DB }, { "db.tf": RENAMED });
          expect(() => assertNoBlockedDestroy(gitCtx(["aws_db_instance.main"]))).not.toThrow();
        });
      });
    });

    describe("a plan that covered only some roots", () => {
      const planned = (roots: { planned: string[]; all: string[] }) =>
        ({
          toolState: {
            selectedMode: REMEDIATE_MODE,
            initialHead: { kind: "branch", name: "main" },
            scanSession: {
              plannedDestroy: { stateful: [], ephemeral: [] },
              lastPlanFingerprint: CURRENT_TREE,
              lastPlanRoots: roots,
            },
          },
          payload: {},
        }) as unknown as ToolContext;

      it("still reads the git diff for a root the plan skipped", () => {
        withTrees({ "stacks/b/db.tf": DB }, { "stacks/b/db.tf": "" });
        expect(() =>
          assertNoBlockedDestroy(planned({ planned: ["stacks/a"], all: ["stacks/a", "stacks/b"] })),
        ).toThrow(/stacks\/b\/aws_db_instance\.main/);
      });

      it("trusts the plan for a root it covered", () => {
        withTrees({ "stacks/a/db.tf": DB }, { "stacks/a/db.tf": "" });
        expect(() =>
          assertNoBlockedDestroy(planned({ planned: ["stacks/a"], all: ["stacks/a", "stacks/b"] })),
        ).not.toThrow();
      });

      it("trusts a single-root plan for the whole tree", () => {
        withTrees({ "db.tf": DB }, { "db.tf": "" });
        expect(() => assertNoBlockedDestroy(planned({ planned: ["."], all: ["."] }))).not.toThrow();
      });

      describe("a planned root speaks only for itself", () => {
        let root: string;
        let cwd: ReturnType<typeof vi.spyOn>;
        beforeEach(() => {
          root = mkdtempSync(join(tmpdir(), "plan-roots-"));
          cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
        });
        afterEach(() => {
          cwd.mockRestore();
          rmSync(root, { recursive: true, force: true });
        });
        const onDisk = (files: Record<string, string>) => {
          for (const [rel, text] of Object.entries(files)) {
            mkdirSync(join(root, rel, ".."), { recursive: true });
            writeFileSync(join(root, rel), text);
          }
        };
        const CALL = 'module "db" {\n  source = "./modules/db"\n}';

        it("does not let root `.` claim a directory nothing calls", () => {
          onDisk({ "main.tf": "", "stacks/b/db.tf": DB });
          withTrees({ "stacks/b/db.tf": DB }, { "stacks/b/db.tf": "" });
          expect(() => assertNoBlockedDestroy(planned({ planned: ["."], all: ["."] }))).toThrow(
            /stacks\/b\/aws_db_instance\.main/,
          );
        });

        it("does not let a root claim an undiscovered directory beneath it", () => {
          onDisk({ "stacks/a/main.tf": "", "stacks/a/sub/db.tf": DB });
          withTrees({ "stacks/a/sub/db.tf": DB }, { "stacks/a/sub/db.tf": "" });
          expect(() =>
            assertNoBlockedDestroy(planned({ planned: ["stacks/a"], all: ["stacks/a"] })),
          ).toThrow(/stacks\/a\/sub\/aws_db_instance\.main/);
        });

        it("does not let a modules.json naming a directory cover it", () => {
          onDisk({
            "main.tf": "",
            ".terraform/modules/modules.json": JSON.stringify({
              Modules: [{ Key: "db", Source: "./modules/db", Dir: "modules/db" }],
            }),
          });
          withTrees({ "modules/db/db.tf": DB }, { "modules/db/db.tf": "" });
          expect(() => assertNoBlockedDestroy(planned({ planned: ["."], all: ["."] }))).toThrow(
            /modules\/db\/aws_db_instance\.main/,
          );
        });

        it("still checks a module dir beneath a planned root", () => {
          withTrees({ "stacks/a/modules/db/db.tf": DB }, { "stacks/a/modules/db/db.tf": "" });
          expect(() =>
            assertNoBlockedDestroy(planned({ planned: ["stacks/a"], all: ["stacks/a"] })),
          ).toThrow(/stacks\/a\/modules\/db\/aws_db_instance\.main/);
        });

        it("does not read module calls out of a block comment", () => {
          onDisk({ "main.tf": `/*\n${CALL}\n*/`, "modules/db/main.tf": "" });
          withTrees({ "modules/db/db.tf": DB }, { "modules/db/db.tf": "" });
          expect(() => assertNoBlockedDestroy(planned({ planned: ["."], all: ["."] }))).toThrow(
            /modules\/db\/aws_db_instance\.main/,
          );
        });

        it("does not read module calls out of a heredoc", () => {
          onDisk({
            "main.tf": `locals {\n  doc = <<EOT\n${CALL}\nEOT\n}`,
            "modules/db/main.tf": "",
          });
          withTrees({ "modules/db/db.tf": DB }, { "modules/db/db.tf": "" });
          expect(() => assertNoBlockedDestroy(planned({ planned: ["."], all: ["."] }))).toThrow(
            /modules\/db\/aws_db_instance\.main/,
          );
        });

        it("does not read module calls out of a file the plan binary does not load", () => {
          onDisk({ "main.tf": "", "notes.tf.bak": CALL, "modules/db/main.tf": "" });
          withTrees({ "modules/db/db.tf": DB }, { "modules/db/db.tf": "" });
          expect(() => assertNoBlockedDestroy(planned({ planned: ["."], all: ["."] }))).toThrow(
            /modules\/db\/aws_db_instance\.main/,
          );
        });

        describe("when the working directory is a subdirectory of the repository", () => {
          beforeEach(() => {
            placement.top = root;
            placement.prefix = "infra";
          });

          it("does not let the planned root `.` excuse a removal at the repository root", () => {
            withTrees({ "db.tf": DB }, { "db.tf": "" });
            expect(() => assertNoBlockedDestroy(planned({ planned: ["."], all: ["."] }))).toThrow(
              /aws_db_instance\.main/,
            );
          });

          it("does not let a planned `envs/prod` excuse a repository-root `envs/prod`", () => {
            withTrees({ "envs/prod/db.tf": DB }, { "envs/prod/db.tf": "" });
            expect(() =>
              assertNoBlockedDestroy(planned({ planned: ["envs/prod"], all: ["envs/prod"] })),
            ).toThrow(/envs\/prod\/aws_db_instance\.main/);
          });

          it("still trusts the plan for the roots it planned, placed under the working directory", () => {
            withTrees({ "infra/db.tf": DB }, { "infra/db.tf": "" });
            expect(() =>
              assertNoBlockedDestroy(planned({ planned: ["."], all: ["."] })),
            ).not.toThrow();
            withTrees({ "infra/envs/prod/db.tf": DB }, { "infra/envs/prod/db.tf": "" });
            expect(() =>
              assertNoBlockedDestroy(planned({ planned: ["envs/prod"], all: ["envs/prod"] })),
            ).not.toThrow();
          });
        });

        it("does not cover a root that was discovered but not planned", () => {
          withTrees({ "stacks/b/db.tf": DB }, { "stacks/b/db.tf": "" });
          expect(() =>
            assertNoBlockedDestroy(
              planned({ planned: ["stacks/a"], all: ["stacks/a", "stacks/b"] }),
            ),
          ).toThrow(/stacks\/b\/aws_db_instance\.main/);
        });

        it("covers only the planned roots, not the module dirs beneath them", () => {
          withTrees({ "modules/db/db.tf": DB }, { "modules/db/db.tf": "" });
          expect(() => assertNoBlockedDestroy(planned({ planned: ["."], all: ["."] }))).toThrow(
            /modules\/db\/aws_db_instance\.main/,
          );
          withTrees({ "db.tf": DB }, { "db.tf": "" });
          expect(() =>
            assertNoBlockedDestroy(planned({ planned: ["."], all: ["."] })),
          ).not.toThrow();
        });
      });

      it("reads the whole diff when the plan recorded no roots", () => {
        withTrees({ "db.tf": DB }, { "db.tf": "" });
        const ctx = planned({ planned: [], all: [] });
        delete (ctx.toolState.scanSession as { lastPlanRoots?: unknown }).lastPlanRoots;
        expect(() => assertNoBlockedDestroy(ctx)).toThrow(/aws_db_instance\.main/);
      });
    });
  });

  it("no-ops when no plan ran, or outside a guarded mode", () => {
    expect(() => assertNoBlockedDestroy(ctx(REMEDIATE_MODE, undefined))).not.toThrow();
    expect(() => assertNoBlockedDestroy(ctx("Build", statefulDestroy))).not.toThrow();
    expect(() => assertNoBlockedDestroy(ctx(undefined, statefulDestroy))).not.toThrow();
  });
});

describe("refactor equivalence guardrail (never push an unproven refactor)", () => {
  // assertRefactorEquivalence reads toolState.refactorEquivalence, plus — for the
  // `.tofu` blind-spot check — the run's changed-file list. Without an
  // `initialHead` there is no baseline, `changedFilesSinceRunStart` returns [],
  // and that check is inert, which is what keeps these cases minimal.
  const ctx = (
    selectedMode: string | undefined,
    refactorEquivalence: ScanSession["refactorEquivalence"],
  ) =>
    ({
      toolState: { selectedMode, scanSession: { refactorEquivalence: bound(refactorEquivalence) } },
      payload: {},
    }) as unknown as ToolContext;

  const uncovered = {
    equivalent: false,
    resource_set_equivalent: true,
    arg_names_equivalent: true,
    moves_exhaustive: false,
    moves_detected: 1,
    validate_passed: true,
    fmt_clean: true,
    uncovered_moves: [{ from: "aws_s3_bucket.logs", to: "module.storage.aws_s3_bucket.logs" }],
    reasons: ["1 relocated resource(s) have NO `moved {}` block"],
  };

  it("blocks a push whose refactor could not be proven equivalent", () => {
    expect(() => assertRefactorEquivalence(ctx(REFACTOR_MODE, uncovered))).toThrow(
      /refactor equivalence guardrail/,
    );
    // the dangerous uncovered move is named so the agent can fix it.
    expect(() => assertRefactorEquivalence(ctx(REFACTOR_MODE, uncovered))).toThrow(
      /aws_s3_bucket\.logs/,
    );
  });

  describe("the one `unverifiable` a plan can settle — a repetition that changed level", () => {
    // The correct refactor that used to be un-pushable: `for_each` moved onto the
    // module call, one per-key `moved {}` block for every instance, and a
    // keys-free proof that cannot confirm the key set is complete without
    // evaluating `local.buckets`. Terraform's own pure-move plan answers exactly
    // that question, so it discharges this doubt and no other.
    const keyedRelevel = {
      equivalent: false,
      verdict: "unverifiable" as const,
      resource_set_equivalent: true,
      arg_names_equivalent: true,
      moves_exhaustive: true,
      moves_detected: 2,
      validate_passed: true,
      fmt_clean: true,
      uncovered_moves: [],
      reasons: [
        "the repetition moved between levels — Corroborate with a plan against real state.",
      ],
      unsettled_only_keyed_relevel: true,
    };
    const withPlan = (
      refactorEquivalence: ScanSession["refactorEquivalence"],
      session: Partial<ScanSession> = {},
    ) =>
      ({
        toolState: {
          selectedMode: REFACTOR_MODE,
          scanSession: {
            refactorEquivalence: bound(refactorEquivalence),
            lastPlanTotals: { to_add: 0, to_change: 0, to_destroy: 0, destructive: 0 },
            lastPlanPureMove: true,
            lastPlanFingerprint: CURRENT_TREE,
            ...session,
          },
        },
        payload: {},
      }) as unknown as ToolContext;

    it("allows it when a pure-move plan of THIS tree corroborates the per-key blocks", () => {
      expect(() => assertRefactorEquivalence(withPlan(keyedRelevel))).not.toThrow();
    });

    it("still refuses it with no plan at all — the floor alone does not settle it", () => {
      expect(() => assertRefactorEquivalence(ctx(REFACTOR_MODE, keyedRelevel))).toThrow(
        /Corroborate with a plan/,
      );
    });

    it("refuses a plan that was not a pure move", () => {
      expect(() =>
        assertRefactorEquivalence(
          withPlan(keyedRelevel, {
            lastPlanPureMove: false,
            lastPlanTotals: { to_add: 1, to_change: 0, to_destroy: 1, destructive: 1 },
          }),
        ),
      ).toThrow(/refactor equivalence guardrail/);
    });

    it("refuses once the tree has moved on past the plan", () => {
      expect(() =>
        assertRefactorEquivalence(
          withPlan(keyedRelevel, { lastPlanFingerprint: "fingerprint-of-an-earlier-tree" }),
        ),
      ).toThrow(/refactor equivalence guardrail/);
    });

    it("discharges THIS doubt only — never an uncovered move or another unsettled check", () => {
      // The narrowness is the whole safety property. A pure-move plan sitting in
      // the session must not license a verdict that failed for any other reason.
      expect(() => assertRefactorEquivalence(withPlan(uncovered))).toThrow(/aws_s3_bucket\.logs/);
      expect(() =>
        assertRefactorEquivalence(
          withPlan({ ...keyedRelevel, unsettled_only_keyed_relevel: false }),
        ),
      ).toThrow(/refactor equivalence guardrail/);
      // and a verdict this session recorded as an established violation is never
      // reached by the escape, whatever the flag says.
      expect(() =>
        assertRefactorEquivalence(withPlan({ ...keyedRelevel, verdict: "declined" })),
      ).toThrow(/refactor equivalence guardrail/);
    });
  });

  it("allows the push when equivalence was proven", () => {
    const proven = {
      equivalent: true,
      resource_set_equivalent: true,
      arg_names_equivalent: true,
      moves_exhaustive: true,
      moves_detected: 2,
      validate_passed: true,
      fmt_clean: true,
      uncovered_moves: [],
      reasons: [],
    };
    expect(() => assertRefactorEquivalence(ctx(REFACTOR_MODE, proven))).not.toThrow();
  });

  describe("a proof reached without reading `.tofu` is not a proof of it", () => {
    const proven = {
      equivalent: true,
      resource_set_equivalent: true,
      arg_names_equivalent: true,
      moves_exhaustive: true,
      moves_detected: 1,
      validate_passed: true,
      fmt_clean: true,
      uncovered_moves: [],
      reasons: [],
    };
    // With a baseline present the guard consults the changed-file list. The
    // equivalence checker reads `.tf`/`.tfvars` only, so an edit confined to a
    // `.tofu` is invisible on BOTH sides of the comparison and comes back
    // "equivalent" from two trees that never contained it.
    const provenCtx = () =>
      ({
        toolState: {
          selectedMode: REFACTOR_MODE,
          initialHead: { kind: "branch", name: "main" },
          scanSession: { refactorEquivalence: bound(proven) },
        },
        payload: {},
      }) as unknown as ToolContext;

    beforeEach(() => {
      shellMock.mockImplementation((_bin: string, args: string[]) =>
        args[0] === "rev-parse" ? "basesha" : "main.tf\nmain.tofu\n",
      );
    });

    it("refuses to present it as an equivalence claim, and names the files", () => {
      expect(() => assertRefactorEquivalence(provenCtx())).toThrow(
        /refactor equivalence guardrail/,
      );
      expect(() => assertRefactorEquivalence(provenCtx())).toThrow(/main\.tofu/);
    });

    it("still allows a proven refactor that touched no `.tofu`", () => {
      shellMock.mockImplementation((_bin: string, args: string[]) =>
        args[0] === "rev-parse" ? "basesha" : "main.tf\nmodules/net/vpc.tf\n",
      );
      expect(() => assertRefactorEquivalence(provenCtx())).not.toThrow();
    });
  });

  describe("a proof binds to the tree it compared — a stale one never stands", () => {
    const proven = {
      equivalent: true,
      resource_set_equivalent: true,
      arg_names_equivalent: true,
      moves_exhaustive: true,
      moves_detected: 1,
      validate_passed: true,
      fmt_clean: true,
      uncovered_moves: [],
      reasons: [],
    };
    const proofCtx = (refactorEquivalence: ScanSession["refactorEquivalence"]) =>
      ({
        toolState: { selectedMode: REFACTOR_MODE, scanSession: { refactorEquivalence } },
        payload: {},
      }) as unknown as ToolContext;

    it("refuses a proven verdict once the tree has changed since it was recorded", () => {
      const stale = { ...proven, tree_fingerprint: "fingerprint-of-the-tree-before-the-edit" };
      expect(() => assertRefactorEquivalence(proofCtx(stale))).toThrow(
        /changed after terraform_equivalence_check proved it/,
      );
    });

    it("refuses a proof recorded with no fingerprint — it cannot be shown to describe this tree", () => {
      expect(() => assertRefactorEquivalence(proofCtx(proven))).toThrow(
        /changed after terraform_equivalence_check proved it/,
      );
    });

    it("allows the verdict while the tree still hashes to the proof", () => {
      expect(() =>
        assertRefactorEquivalence(proofCtx({ ...proven, tree_fingerprint: CURRENT_TREE })),
      ).not.toThrow();
    });

    it("does not let a pure-move plan discharge a stale unverifiable proof", () => {
      const stale = {
        ...proven,
        equivalent: false,
        verdict: "unverifiable" as const,
        unsettled_only_keyed_relevel: true,
        tree_fingerprint: "an-earlier-tree",
      };
      const c = {
        toolState: {
          selectedMode: REFACTOR_MODE,
          scanSession: {
            refactorEquivalence: stale,
            lastPlanTotals: { to_add: 0, to_change: 0, to_destroy: 0, destructive: 0 },
            lastPlanPureMove: true,
            lastPlanFingerprint: CURRENT_TREE,
          },
        },
        payload: {},
      } as unknown as ToolContext;
      expect(() => assertRefactorEquivalence(c)).toThrow(/refactor equivalence guardrail/);
    });
  });

  it("no-ops when no equivalence check ran, or outside a guarded mode", () => {
    // a remediation never runs the check → nothing recorded → no-op.
    expect(() => assertRefactorEquivalence(ctx(REMEDIATE_MODE, undefined))).not.toThrow();
    // an unproven verdict in a non-guarded mode is ignored.
    expect(() => assertRefactorEquivalence(ctx("Build", uncovered))).not.toThrow();
    expect(() => assertRefactorEquivalence(ctx(undefined, uncovered))).not.toThrow();
  });
});

describe("rename guardrail (a rename is a destroy + create, in EVERY guarded mode)", () => {
  // a `moved {}` block only covers a rename when its target resolves in the
  // pushed tree, which is read from the working directory.
  let renameRoot: string;
  const treeModes: Record<string, string> = {};
  let hiddenPaths: ReadonlySet<string> = new Set();
  let renameCwd: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    renameRoot = mkdtempSync(join(tmpdir(), "rename-target-"));
    renameCwd = vi.spyOn(process, "cwd").mockReturnValue(renameRoot);
  });
  afterEach(() => {
    for (const key of Object.keys(treeModes)) delete treeModes[key];
    hiddenPaths = new Set();
    renameCwd.mockRestore();
    rmSync(renameRoot, { recursive: true, force: true });
  });
  const pushedTree = (files: Record<string, string>) => {
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(renameRoot, rel, ".."), { recursive: true });
      writeFileSync(join(renameRoot, rel), text);
    }
  };

  // both trees come from `git show <ref>:<path>`; the mock answers rev-parse,
  // the changed-file list, and each ref's content separately.
  const withTrees = (
    base: Record<string, string>,
    head: Record<string, string>,
    changed?: string,
  ) =>
    shellMock.mockImplementation((_bin: string, args: string[]) => {
      if (args[0] === "rev-parse") return revParse(args);
      if (args[0] === "diff") return changed ?? `${Object.keys({ ...base, ...head }).join("\n")}\n`;
      if (args[0] === "ls-tree") {
        return lsTreeAnswer(args, args.includes("basesha") ? base : head, treeModes, hiddenPaths);
      }
      const spec = args[1] ?? "";
      const [ref, path] = [spec.slice(0, spec.indexOf(":")), spec.slice(spec.indexOf(":") + 1)];
      const tree = ref === "basesha" ? base : head;
      // `$` IGNORES the onError callback's return value and yields the trimmed
      // stdout, so a path absent at this ref reads as "" in production — the mock
      // must say the same or the gate is tested against semantics it never sees.
      return tree[path] ?? "";
    });

  const ctx = (selectedMode: string | undefined, allowReplace?: string[]) =>
    ({
      toolState: { selectedMode, initialHead: { kind: "branch", name: "main" }, scanSession: {} },
      payload: { allowReplace },
    }) as unknown as ToolContext;

  const SG = (name: string) => `resource "aws_security_group" "${name}" {\n  name = "x"\n}`;

  it("refuses a rename with nothing declaring it", () => {
    withTrees({ "main.tf": SG("open") }, { "main.tf": SG("locked") });
    const run = () => assertNoUncoveredRename(ctx(REMEDIATE_MODE));
    expect(run).toThrow(/DESTROY and a CREATE/);
    // the addresses are named — this is the resource at risk.
    expect(run).toThrow(/aws_security_group\.open disappeared/);
    expect(run).toThrow(/aws_security_group\.locked appeared/);
  });

  it("accepts the rename when a `moved {}` block declares it", () => {
    const head = `${SG("locked")}\nmoved {\n  from = aws_security_group.open\n  to   = aws_security_group.locked\n}`;
    pushedTree({ "main.tf": head });
    withTrees({ "main.tf": SG("open") }, { "main.tf": head });
    expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).not.toThrow();
  });

  it("refuses a `moved {}` block whose target does not resolve in the pushed tree", () => {
    const head = `${SG("locked")}\nmoved {\n  from = aws_security_group.open\n  to   = aws_security_group.ghost\n}`;
    pushedTree({ "main.tf": head });
    withTrees({ "main.tf": SG("open") }, { "main.tf": head });
    expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).toThrow(
      /aws_security_group\.open disappeared/,
    );
  });

  it("does not credit a `moved {}` block that was already there", () => {
    // a repo carrying moves from an EARLIER refactor is not relocating now, so
    // an old block must not license today's rename.
    const OLD_MOVE = `moved {\n  from = aws_security_group.open\n  to   = aws_security_group.locked\n}`;
    withTrees(
      { "main.tf": `${SG("open")}\n${OLD_MOVE}` },
      { "main.tf": `${SG("locked")}\n${OLD_MOVE}` },
    );
    expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).toThrow(/DESTROY and a CREATE/);
  });

  it("accepts an instance-keyed `moved {}` block — one block per key, one relocation", () => {
    const head = `${SG("locked")}\nmoved {\n  from = aws_security_group.open["a"]\n  to   = aws_security_group.locked["a"]\n}`;
    pushedTree({ "main.tf": head });
    withTrees({ "main.tf": SG("open") }, { "main.tf": head });
    expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).not.toThrow();
  });

  describe("count and for_each on the same address (the instances are re-keyed)", () => {
    const TOPIC = (repeat: string) =>
      `resource "aws_sns_topic" "alerts" {\n  ${repeat}\n  name = "alerts"\n}`;
    const COUNT = TOPIC("count = 2");
    const FOR_EACH = TOPIC('for_each = toset(["0", "1"])');

    it("refuses count turned into for_each with no `moved {}` block", () => {
      withTrees({ "main.tf": COUNT }, { "main.tf": FOR_EACH });
      const run = () => assertNoUncoveredRename(ctx(REMEDIATE_MODE));
      expect(run).toThrow(/DESTROY and a CREATE/);
      expect(run).toThrow(/aws_sns_topic\.alerts changed from `count` to `for_each`/);
    });

    it("refuses for_each turned into count", () => {
      withTrees({ "main.tf": FOR_EACH }, { "main.tf": COUNT });
      expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).toThrow(
        /aws_sns_topic\.alerts changed from `for_each` to `count`/,
      );
    });

    it("names the re-keyed address in the same refusal as a rename", () => {
      withTrees(
        { "main.tf": `${COUNT}\n${SG("open")}` },
        { "main.tf": `${FOR_EACH}\n${SG("locked")}` },
      );
      const run = () => assertNoUncoveredRename(ctx(REMEDIATE_MODE));
      expect(run).toThrow(/aws_security_group\.open disappeared/);
      expect(run).toThrow(/aws_sns_topic\.alerts changed from `count` to `for_each`/);
    });

    it("accepts it when `moved {}` blocks carry the instances over", () => {
      const head = `${FOR_EACH}\nmoved {\n  from = aws_sns_topic.alerts[0]\n  to   = aws_sns_topic.alerts["0"]\n}\nmoved {\n  from = aws_sns_topic.alerts[1]\n  to   = aws_sns_topic.alerts["1"]\n}`;
      pushedTree({ "main.tf": head });
      withTrees({ "main.tf": COUNT }, { "main.tf": head });
      expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).not.toThrow();
    });

    it("does not credit a `moved {}` block that was already in the base", () => {
      const old =
        'moved {\n  from = aws_sns_topic.alerts[0]\n  to   = aws_sns_topic.alerts["0"]\n}';
      withTrees({ "main.tf": `${COUNT}\n${old}` }, { "main.tf": `${FOR_EACH}\n${old}` });
      expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).toThrow(/DESTROY and a CREATE/);
    });

    const move = (from: string, to: string) =>
      `moved {\n  from = aws_sns_topic.alerts${from}\n  to   = aws_sns_topic.alerts${to}\n}`;

    it("refuses when one `moved {}` block covers only some of the instances", () => {
      const head = `${FOR_EACH}\n${move("[0]", '["0"]')}`;
      pushedTree({ "main.tf": head });
      withTrees({ "main.tf": COUNT }, { "main.tf": head });
      const run = () => assertNoUncoveredRename(ctx(REMEDIATE_MODE));
      expect(run).toThrow(/DESTROY and a CREATE/);
      expect(run).toThrow(/aws_sns_topic\.alerts: no `moved \{\}` block for instance \[1\]/);
    });

    it("refuses a `moved {}` block whose target key is not in the new set", () => {
      const head = `${FOR_EACH}\n${move("[0]", '["0"]')}\n${move("[1]", '["x"]')}`;
      pushedTree({ "main.tf": head });
      withTrees({ "main.tf": COUNT }, { "main.tf": head });
      expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).toThrow(
        /no `moved \{\}` block for instance \[1\]/,
      );
    });

    it("refuses a `moved {}` block written in the wrong key form", () => {
      // `[0]` to `[0]` keeps the count syntax on a for_each resource: it moves nothing
      const head = `${FOR_EACH}\n${move("[0]", "[0]")}\n${move("[1]", "[1]")}`;
      pushedTree({ "main.tf": head });
      withTrees({ "main.tf": COUNT }, { "main.tf": head });
      expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).toThrow(/DESTROY and a CREATE/);
    });

    it("asks for allow_replace for an instance the new set has no place for", () => {
      const three = TOPIC("count = 3");
      const head = `${FOR_EACH}\n${move("[0]", '["0"]')}\n${move("[1]", '["1"]')}`;
      pushedTree({ "main.tf": head });
      withTrees({ "main.tf": three }, { "main.tf": head });
      expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).toThrow(
        /no `moved \{\}` block for instance \[2\]/,
      );
    });

    it("refuses when the keys cannot be listed from the source, whatever `moved {}` says", () => {
      const dynamic = TOPIC("for_each = var.topics");
      const head = `${COUNT}\n${move('["a"]', "[0]")}`;
      pushedTree({ "main.tf": head });
      withTrees({ "main.tf": dynamic }, { "main.tf": head });
      expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).toThrow(
        /instance keys cannot be listed from the source/,
      );
      // naming the address is the operator's explicit answer
      expect(() =>
        assertNoUncoveredRename(ctx(REMEDIATE_MODE, ["aws_sns_topic.alerts"])),
      ).not.toThrow();
    });

    it("carries a for_each over to count only when every instance has its block", () => {
      const keyed = TOPIC('for_each = toset(["a", "b"])');
      const full = `${COUNT}\n${move('["a"]', "[0]")}\n${move('["b"]', "[1]")}`;
      pushedTree({ "main.tf": full });
      withTrees({ "main.tf": keyed }, { "main.tf": full });
      expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).not.toThrow();
      const partial = `${COUNT}\n${move('["a"]', "[0]")}`;
      pushedTree({ "main.tf": partial });
      withTrees({ "main.tf": keyed }, { "main.tf": partial });
      expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).toThrow(
        /no `moved \{\}` block for instance \["b"\]/,
      );
    });

    it("accepts it when the operator allowed the replacement", () => {
      withTrees({ "main.tf": COUNT }, { "main.tf": FOR_EACH });
      expect(() =>
        assertNoUncoveredRename(ctx(REMEDIATE_MODE, ["aws_sns_topic.alerts"])),
      ).not.toThrow();
    });

    it("leaves a resource whose repetition did not change kind alone", () => {
      withTrees({ "main.tf": COUNT }, { "main.tf": TOPIC("count = 3") });
      expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).not.toThrow();
      withTrees({ "main.tf": FOR_EACH }, { "main.tf": TOPIC('for_each = toset(["a"])') });
      expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).not.toThrow();
    });

    it("leaves an edit to the resource body alone", () => {
      withTrees(
        { "main.tf": COUNT },
        { "main.tf": COUNT.replace('name = "alerts"', 'name = "alerts-2"') },
      );
      expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).not.toThrow();
    });

    it("does not read a count in another directory's resource of the same name", () => {
      withTrees(
        { "env/dev/main.tf": COUNT, "env/prod/main.tf": FOR_EACH },
        { "env/dev/main.tf": COUNT, "env/prod/main.tf": FOR_EACH },
      );
      expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).not.toThrow();
    });
  });

  describe("a lost `prevent_destroy` makes the pull request carry needs-human", () => {
    const DB = (lifecycle: string) =>
      `resource "aws_db_instance" "main" {\n  identifier = "main"\n${lifecycle}}`;
    const GUARDED = "  lifecycle {\n    prevent_destroy = true\n  }\n";
    const labelsAfter = (
      base: Record<string, string>,
      head: Record<string, string>,
      mode: string | undefined = REMEDIATE_MODE,
      changed?: string,
    ) => {
      withTrees(base, head, changed);
      const c = ctx(mode);
      // the gate must not refuse: it only records
      expect(() => noteWeakenedLifecycleGuards(c)).not.toThrow();
      return requiredPrLabels(c);
    };

    it("labels a push that removes the lifecycle block", () => {
      expect(labelsAfter({ "main.tf": DB(GUARDED) }, { "main.tf": DB("") })).toEqual([
        "needs-human",
      ]);
    });

    it("labels a push that removes only the prevent_destroy line", () => {
      const other = "  lifecycle {\n    ignore_changes = [tags]\n  }\n";
      expect(labelsAfter({ "main.tf": DB(GUARDED) }, { "main.tf": DB(other) })).toEqual([
        "needs-human",
      ]);
    });

    it("labels a push that sets prevent_destroy to false", () => {
      const off = "  lifecycle {\n    prevent_destroy = false\n  }\n";
      expect(labelsAfter({ "main.tf": DB(GUARDED) }, { "main.tf": DB(off) })).toEqual([
        "needs-human",
      ]);
    });

    it("labels a push that makes the guard conditional", () => {
      const cond = "  lifecycle {\n    prevent_destroy = var.protect\n  }\n";
      expect(labelsAfter({ "main.tf": DB(GUARDED) }, { "main.tf": DB(cond) })).toEqual([
        "needs-human",
      ]);
    });

    it("labels a push that deletes a guarded resource", () => {
      expect(labelsAfter({ "main.tf": DB(GUARDED) }, { "main.tf": SG("x") })).toEqual([
        "needs-human",
      ]);
    });

    it("labels a shorter backup retention, and not a longer one", () => {
      const kept = (days: number) => DB(`  backup_retention_period = ${days}\n`);
      expect(labelsAfter({ "main.tf": kept(30) }, { "main.tf": kept(7) })).toEqual(["needs-human"]);
      expect(labelsAfter({ "main.tf": kept(7) }, { "main.tf": kept(30) })).toEqual([]);
    });

    it("follows a resource with a shorter retention to where it moved", () => {
      const kept = (name: string, days: number) =>
        `resource "aws_db_instance" "${name}" {\n  backup_retention_period = ${days}\n}\n`;
      const moved = (to: string) => `moved {\n  from = aws_db_instance.main\n  to   = ${to}\n}\n`;
      const call = 'module "db" {\n  source = "./modules/db"\n}\n';
      const base = { "main.tf": kept("main", 30) };
      const renamed = (days: number) => ({
        "main.tf": `${kept("primary", days)}${moved("aws_db_instance.primary")}`,
      });
      const intoModule = (days: number) => ({
        "main.tf": `${call}${moved("module.db.aws_db_instance.this")}`,
        "modules/db/main.tf": kept("this", days),
      });
      expect(labelsAfter(base, renamed(7))).toEqual(["needs-human"]);
      expect(labelsAfter(base, renamed(30))).toEqual([]);
      expect(labelsAfter(base, intoModule(7))).toEqual(["needs-human"]);
      expect(labelsAfter(base, intoModule(30))).toEqual([]);
    });

    it("compares the recovery settings of a module call that points elsewhere", () => {
      const db = (days: number) =>
        `resource "aws_db_instance" "main" {\n  backup_retention_period = ${days}\n}\n`;
      const tree = (source: string) => ({
        "main.tf": `module "db" {\n  source = "./modules/${source}"\n}\n`,
        "modules/a/main.tf": db(30),
        "modules/b/main.tf": db(7),
        "modules/c/main.tf": db(30),
      });
      expect(labelsAfter(tree("a"), tree("b"))).toEqual(["needs-human"]);
      expect(labelsAfter(tree("a"), tree("c"))).toEqual([]);
    });

    it("labels a guard dropped in a JSON configuration", () => {
      const json = (lifecycle: object) =>
        JSON.stringify({
          resource: { aws_db_instance: { main: { identifier: "main", ...lifecycle } } },
        });
      expect(
        labelsAfter(
          { "main.tf.json": json({ lifecycle: { prevent_destroy: true } }) },
          { "main.tf.json": json({}) },
        ),
      ).toEqual(["needs-human"]);
    });

    describe("a moved resource keeps its guard, or the loss is recorded", () => {
      const moved = (to: string) => `moved {\n  from = aws_db_instance.main\n  to   = ${to}\n}`;
      const renamed = (lifecycle: string) => DB(lifecycle).replace('"main" {', '"primary" {');

      it("labels a guarded resource moved to a name that has no guard", () => {
        const head = `${renamed("")}\n${moved("aws_db_instance.primary")}`;
        pushedTree({ "main.tf": head });
        expect(labelsAfter({ "main.tf": DB(GUARDED) }, { "main.tf": head })).toEqual([
          "needs-human",
        ]);
      });

      it("labels a guarded resource moved to a name that turns the guard off", () => {
        const off = "  lifecycle {\n    prevent_destroy = false\n  }\n";
        const head = `${renamed(off)}\n${moved("aws_db_instance.primary")}`;
        pushedTree({ "main.tf": head });
        expect(labelsAfter({ "main.tf": DB(GUARDED) }, { "main.tf": head })).toEqual([
          "needs-human",
        ]);
      });

      it("does not label a move that keeps the guard on", () => {
        const head = `${renamed(GUARDED)}\n${moved("aws_db_instance.primary")}`;
        pushedTree({ "main.tf": head });
        expect(labelsAfter({ "main.tf": DB(GUARDED) }, { "main.tf": head })).toEqual([]);
      });

      it("reads the guard in a local module a resource is moved into", () => {
        const root = `module "db" {\n  source = "./modules/db"\n}\n${moved("module.db.aws_db_instance.main")}`;
        const guardedModule = { "main.tf": root, "modules/db/main.tf": DB(GUARDED) };
        pushedTree(guardedModule);
        expect(labelsAfter({ "main.tf": DB(GUARDED) }, guardedModule)).toEqual([]);
        const bare = { "main.tf": root, "modules/db/main.tf": DB("") };
        pushedTree(bare);
        expect(labelsAfter({ "main.tf": DB(GUARDED) }, bare)).toEqual(["needs-human"]);
      });

      it("labels a move to a target it cannot resolve", () => {
        const head = `${renamed(GUARDED)}\n${moved("module.elsewhere.aws_db_instance.main")}`;
        pushedTree({ "main.tf": head });
        expect(labelsAfter({ "main.tf": DB(GUARDED) }, { "main.tf": head })).toEqual([
          "needs-human",
        ]);
      });

      it("keeps a conditional guard conditional on the same expression", () => {
        const cond = (e: string) => `  lifecycle {\n    prevent_destroy = ${e}\n  }\n`;
        const same = `${renamed(cond("var.protect"))}\n${moved("aws_db_instance.primary")}`;
        pushedTree({ "main.tf": same });
        expect(labelsAfter({ "main.tf": DB(cond("var.protect")) }, { "main.tf": same })).toEqual(
          [],
        );
        const other = `${renamed(cond("var.other"))}\n${moved("aws_db_instance.primary")}`;
        pushedTree({ "main.tf": other });
        expect(labelsAfter({ "main.tf": DB(cond("var.protect")) }, { "main.tf": other })).toEqual([
          "needs-human",
        ]);
        const on = `${renamed(GUARDED)}\n${moved("aws_db_instance.primary")}`;
        pushedTree({ "main.tf": on });
        expect(labelsAfter({ "main.tf": DB(cond("var.protect")) }, { "main.tf": on })).toEqual([]);
      });
    });

    describe("separate root directories have separate state", () => {
      it("does not credit a guard the same address keeps in another directory", () => {
        expect(
          labelsAfter(
            { "a/main.tf": DB(GUARDED), "b/main.tf": SG("x") },
            { "a/main.tf": SG("x"), "b/main.tf": DB(GUARDED) },
          ),
        ).toEqual(["needs-human"]);
      });

      it("labels a guarded resource deleted in one directory though another declares it", () => {
        expect(
          labelsAfter(
            { "a/main.tf": DB(GUARDED), "b/main.tf": DB(GUARDED) },
            { "a/main.tf": SG("x"), "b/main.tf": DB(GUARDED) },
          ),
        ).toEqual(["needs-human"]);
      });
    });

    describe("override files", () => {
      const off = "  lifecycle {\n    prevent_destroy = false\n  }\n";
      const OVERRIDE = (lifecycle: string) => `resource "aws_db_instance" "main" {\n${lifecycle}}`;

      it("labels an override that switches the guard off, though the base file did not change", () => {
        expect(
          labelsAfter(
            { "main.tf": DB(GUARDED) },
            { "main.tf": DB(GUARDED), "override.tf": OVERRIDE(off) },
            REMEDIATE_MODE,
            "override.tf\n",
          ),
        ).toEqual(["needs-human"]);
      });

      it("labels a `_override.tf` that does the same", () => {
        expect(
          labelsAfter(
            { "main.tf": DB(GUARDED) },
            { "main.tf": DB(GUARDED), "db_override.tf": OVERRIDE(off) },
            REMEDIATE_MODE,
            "db_override.tf\n",
          ),
        ).toEqual(["needs-human"]);
      });

      it("does not let an override that does not mention the guard change the recorded state", () => {
        const other = "  lifecycle {\n    create_before_destroy = true\n  }\n";
        // sorted before the base file, so it would overwrite the base state if it were read as `none`
        expect(
          labelsAfter(
            { "main.tf": DB(GUARDED) },
            { "main.tf": DB(GUARDED), "a_override.tf": OVERRIDE(other) },
            REMEDIATE_MODE,
            "a_override.tf\n",
          ),
        ).toEqual([]);
        expect(
          labelsAfter(
            { "main.tf": DB(GUARDED), "a_override.tf": OVERRIDE(other) },
            { "main.tf": DB(GUARDED), "a_override.tf": OVERRIDE("") },
            REMEDIATE_MODE,
            "a_override.tf\n",
          ),
        ).toEqual([]);
      });

      it("does not label an override that turns the guard on, or one that is removed", () => {
        expect(
          labelsAfter(
            { "main.tf": DB("") },
            { "main.tf": DB(""), "override.tf": OVERRIDE(GUARDED) },
            REMEDIATE_MODE,
            "override.tf\n",
          ),
        ).toEqual([]);
        expect(
          labelsAfter(
            { "main.tf": DB(GUARDED), "override.tf": OVERRIDE(off) },
            { "main.tf": DB(GUARDED) },
            REMEDIATE_MODE,
            "override.tf\n",
          ),
        ).toEqual([]);
      });
    });

    describe("a comment before the setting does not hide it", () => {
      const off = "  lifecycle {\n    /* off for now */ prevent_destroy = false\n  }\n";

      it.each([
        ["the setting", off],
        ["the lifecycle block", "  /* note */ lifecycle {\n    prevent_destroy = false\n  }\n"],
      ])("labels an override that switches the guard off behind a comment on %s", (_name, body) => {
        expect(
          labelsAfter(
            { "main.tf": DB(GUARDED) },
            {
              "main.tf": DB(GUARDED),
              "override.tf": `resource "aws_db_instance" "main" {\n${body}}`,
            },
            REMEDIATE_MODE,
            "override.tf\n",
          ),
        ).toEqual(["needs-human"]);
      });

      it("labels the removal of a guard written behind a comment", () => {
        const noted = "  lifecycle {\n    /* keep */ prevent_destroy = true\n  }\n";
        expect(labelsAfter({ "main.tf": DB(noted) }, { "main.tf": DB("") })).toEqual([
          "needs-human",
        ]);
      });
    });

    describe("each binary reads its own set of files", () => {
      it("labels a `.tofu` file that hides the guarded `.tf` file from OpenTofu", () => {
        expect(
          labelsAfter(
            { "main.tf": DB(GUARDED) },
            { "main.tf": DB(GUARDED), "main.tofu": SG("x") },
            REMEDIATE_MODE,
            "main.tofu\n",
          ),
        ).toEqual(["needs-human"]);
      });

      it("labels a guard that moved to a `.tofu` file Terraform does not read", () => {
        expect(
          labelsAfter(
            { "main.tf": DB(GUARDED) },
            { "main.tf": DB(""), "main.tofu": DB(GUARDED) },
            REMEDIATE_MODE,
            "main.tf\nmain.tofu\n",
          ),
        ).toEqual(["needs-human"]);
      });

      it("does not label a `.tofu` twin that keeps the guard", () => {
        expect(
          labelsAfter(
            { "main.tf": DB(GUARDED) },
            { "main.tf": DB(GUARDED), "main.tofu": DB(GUARDED) },
            REMEDIATE_MODE,
            "main.tofu\n",
          ),
        ).toEqual([]);
      });
    });

    describe("a module call that goes takes the guards inside it", () => {
      const call = (name: string, source: string) =>
        `module "${name}" {\n  source = "${source}"\n}\n`;
      const moved = (from: string, to: string) => `moved {\n  from = ${from}\n  to   = ${to}\n}\n`;
      const inModule = { "modules/db/main.tf": DB(GUARDED) };
      const root = call("db", "./modules/db");
      const push = (head: Record<string, string>) => {
        pushedTree(head);
        return labelsAfter({ "main.tf": root, ...inModule }, head, REMEDIATE_MODE, "main.tf\n");
      };

      it("labels a removed call", () => {
        expect(push({ "main.tf": SG("x"), ...inModule })).toEqual(["needs-human"]);
      });

      it("labels a call pointed at a module without the guard", () => {
        const head = {
          "main.tf": call("db", "./modules/bare"),
          "modules/bare/main.tf": DB(""),
          ...inModule,
        };
        expect(push(head)).toEqual(["needs-human"]);
      });

      it("labels a removed call that reaches the guard through a nested module", () => {
        const tree = { "modules/app/main.tf": call("db", "../db"), ...inModule };
        const head = { "main.tf": SG("x"), ...tree };
        pushedTree(head);
        expect(
          labelsAfter(
            { "main.tf": call("app", "./modules/app"), ...tree },
            head,
            REMEDIATE_MODE,
            "main.tf\n",
          ),
        ).toEqual(["needs-human"]);
      });

      it("does not label a call pointed at a module that keeps the guard", () => {
        const head = {
          "main.tf": call("db", "./modules/copy"),
          "modules/copy/main.tf": DB(GUARDED),
          ...inModule,
        };
        expect(push(head)).toEqual([]);
      });

      it("does not label a call renamed with a `moved {}` block", () => {
        const head = {
          "main.tf": `${call("data", "./modules/db")}${moved("module.db", "module.data")}`,
          ...inModule,
        };
        expect(push(head)).toEqual([]);
      });

      it("does not label a resource moved out of the module with its guard", () => {
        const head = {
          "main.tf": `${DB(GUARDED)}\n${moved("module.db.aws_db_instance.main", "aws_db_instance.main")}`,
          ...inModule,
        };
        expect(push(head)).toEqual([]);
      });

      it("does not label the removal of a module that guards nothing", () => {
        const bare = { "modules/db/main.tf": DB("") };
        const head = { "main.tf": SG("x"), ...bare };
        pushedTree(head);
        expect(
          labelsAfter({ "main.tf": root, ...bare }, head, REMEDIATE_MODE, "main.tf\n"),
        ).toEqual([]);
      });
    });

    describe("a conditional guard is judged by its expression", () => {
      const cond = (e: string) => `  lifecycle {\n    prevent_destroy = ${e}\n  }\n`;
      it.each([
        ["one expression for another", "var.protect", "var.other"],
        ["an expression that is always false", "var.protect", "var.protect && false"],
        ["a quoted false", "true", '"false"'],
        ["a quoted false for an expression", "var.protect", '"false"'],
      ])("labels %s", (_name, was, now) => {
        expect(labelsAfter({ "main.tf": DB(cond(was)) }, { "main.tf": DB(cond(now)) })).toEqual([
          "needs-human",
        ]);
      });

      it.each([
        [
          "the same expression reformatted",
          'var.protect && var.env == "prod"',
          'var.protect&&var.env=="prod"',
        ],
        ["a comment added", "var.protect", "var.protect # keep"],
        ["a block comment added", "var.protect", "/* keep */ var.protect"],
        ["a line comment inside parentheses", "var.protect", "(\n// keep\nvar.protect\n)"],
        ["the expression made literal true", "var.protect", "true"],
        ["a quoted true read as true", "true", '"true"'],
        ["parentheses around the same expression", "var.protect", "(var.protect)"],
      ])("does not label %s", (_name, was, now) => {
        expect(labelsAfter({ "main.tf": DB(cond(was)) }, { "main.tf": DB(cond(now)) })).toEqual([]);
      });
    });

    describe("files git does not hand over as plain text", () => {
      it("labels a changed file that is a symlink: its text is its target's name, not Terraform", () => {
        // `main.tf` now points at `real.tf`, which carries the guard: read as text it would be an
        // empty file, and a guard that cannot be shown to be kept is not shown
        treeModes["main.tf"] = "120000";
        const labels = labelsAfter(
          { "main.tf": DB(GUARDED) },
          { "main.tf": "real.tf", "real.tf": DB(GUARDED) },
        );
        expect(labels).toEqual(["needs-human"]);
      });

      it("does not refuse a symlink the push left alone", () => {
        treeModes["main.tf"] = "120000";
        const tree = { "main.tf": "real.tf", "real.tf": DB(GUARDED) };
        expect(labelsAfter(tree, tree, REMEDIATE_MODE, "real.tf\n")).toEqual([]);
      });

      it("reads a file whose name git would quote", () => {
        const dir = "módulo";
        expect(
          labelsAfter({ [`${dir}/main.tf`]: DB(GUARDED) }, { [`${dir}/main.tf`]: DB("") }),
        ).toEqual(["needs-human"]);
        expect(
          labelsAfter({ [`${dir}/main.tf`]: DB(GUARDED) }, { [`${dir}/main.tf`]: DB(GUARDED) }),
        ).toEqual([]);
      });

      it("labels a changed file that exists but is missing from its directory's listing", () => {
        hiddenPaths = new Set(["main.tf"]);
        expect(labelsAfter({ "main.tf": DB(GUARDED) }, { "main.tf": DB(GUARDED) })).toEqual([
          "needs-human",
        ]);
      });
    });

    it("says why: the address is in the recorded reasons", () => {
      withTrees({ "main.tf": DB(GUARDED) }, { "main.tf": DB("") });
      const c = ctx(REMEDIATE_MODE);
      noteWeakenedLifecycleGuards(c);
      const reasons = (c.toolState.scanSession as { escalation?: { guards?: string[] } }).escalation
        ?.guards;
      expect(reasons).toEqual([expect.stringContaining("aws_db_instance.main")]);
    });

    it.each([
      ["a guard that stays", GUARDED, GUARDED],
      ["a guard that is added", "", GUARDED],
      ["a resource that never had one", "", ""],
      [
        "a guard with other lifecycle arguments added",
        GUARDED,
        GUARDED.replace("}\n", "  create_before_destroy = true\n  }\n"),
      ],
    ])("does not label %s", (_name, was, now) => {
      expect(labelsAfter({ "main.tf": DB(was) }, { "main.tf": DB(now) })).toEqual([]);
    });

    it("does not label a guarded resource moved to another file of the same directory", () => {
      expect(labelsAfter({ "main.tf": DB(GUARDED) }, { "db.tf": DB(GUARDED) })).toEqual([]);
    });

    it("does not label a guarded resource whose relocation a `moved {}` block declares", () => {
      const renamed = DB(GUARDED).replace('"main"', '"primary"');
      const head = `${renamed}\nmoved {\n  from = aws_db_instance.main\n  to   = aws_db_instance.primary\n}`;
      pushedTree({ "main.tf": head });
      expect(labelsAfter({ "main.tf": DB(GUARDED) }, { "main.tf": head })).toEqual([]);
    });

    it("does not look in a mode the guardrails do not bind", () => {
      expect(labelsAfter({ "main.tf": DB(GUARDED) }, { "main.tf": DB("") }, "Build")).toEqual([]);
    });

    it("keeps the label for the run: a later push without the loss does not clear it", () => {
      withTrees({ "main.tf": DB(GUARDED) }, { "main.tf": DB("") });
      const c = ctx(REMEDIATE_MODE);
      noteWeakenedLifecycleGuards(c);
      withTrees({ "main.tf": DB(GUARDED) }, { "main.tf": DB(GUARDED) });
      noteWeakenedLifecycleGuards(c);
      expect(requiredPrLabels(c)).toEqual(["needs-human"]);
    });
  });

  it("catches a rename that also RENAMED the file", () => {
    // the bypass `--no-renames` closes: with git's rename detection on, `git
    // diff --name-only` reports only `infra.tf`, the old file is never read, and
    // the disappearance of aws_security_group.open is invisible.
    withTrees(
      { "main.tf": SG("open") },
      { "infra.tf": SG("locked") },
      "main.tf\ninfra.tf\n", // what --no-renames yields: BOTH halves
    );
    expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).toThrow(
      /aws_security_group\.open disappeared/,
    );
  });

  it("does not fire when a file is renamed but its resources are not", () => {
    // the same diff shape as above, and the gate must stay quiet: the directory
    // still declares exactly what it did before.
    withTrees({ "main.tf": SG("open") }, { "infra.tf": SG("open") }, "main.tf\ninfra.tf\n");
    expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).not.toThrow();
  });

  it("does not let a `moved {}` in one directory license another's rename", () => {
    // a moved block is read by the configuration that CONTAINS it, so one in
    // env/dev says nothing about a disappearance in env/prod.
    const dev = `${SG("locked")}\nmoved {\n  from = aws_security_group.open\n  to   = aws_security_group.locked\n}`;
    pushedTree({ "env/dev/main.tf": dev, "env/prod/main.tf": SG("locked") });
    withTrees(
      { "env/dev/main.tf": SG("open"), "env/prod/main.tf": SG("open") },
      { "env/dev/main.tf": dev, "env/prod/main.tf": SG("locked") },
    );
    const run = () => assertNoUncoveredRename(ctx(REMEDIATE_MODE));
    expect(run).toThrow(/env\/prod/);
    expect(run).not.toThrow(/env\/dev:/);
  });

  it("accepts the rename when the operator allowed the replacement", () => {
    withTrees({ "main.tf": SG("open") }, { "main.tf": SG("locked") });
    expect(() =>
      assertNoUncoveredRename(ctx(REMEDIATE_MODE, ["aws_security_group.open"])),
    ).not.toThrow();
    // and via a glob, the same matcher the destroy gate uses.
    expect(() =>
      assertNoUncoveredRename(ctx(REMEDIATE_MODE, ["aws_security_group.*"])),
    ).not.toThrow();
  });

  it("does NOT fire on a type change — the modernisation migrations stay clean", () => {
    // aws_launch_configuration → aws_launch_template, the S3 v4 split and the
    // dependency packs' resource_renamed transforms all change the TYPE.
    withTrees(
      { "main.tf": `resource "aws_launch_configuration" "web" {}` },
      { "main.tf": `resource "aws_launch_template" "web" {}` },
    );
    expect(() => assertNoUncoveredRename(ctx("ModernizeDeprecated"))).not.toThrow();
  });

  it("does NOT fire on a pure delete, a pure add, or an in-place edit", () => {
    withTrees({ "main.tf": SG("open") }, { "main.tf": "" });
    expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).not.toThrow();
    withTrees({ "main.tf": "" }, { "main.tf": SG("open") });
    expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).not.toThrow();
    withTrees(
      { "main.tf": SG("open") },
      { "main.tf": `resource "aws_security_group" "open" {\n  name = "y"\n}` },
    );
    expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).not.toThrow();
  });

  it("does NOT fire when a block moves between FILES of one directory", () => {
    // Terraform's unit is the directory: main.tf → s3.tf is not a rename.
    withTrees(
      { "main.tf": SG("open"), "sg.tf": "" },
      { "main.tf": "", "sg.tf": SG("open") },
      "main.tf\nsg.tf\n",
    );
    expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).not.toThrow();
  });

  it("scopes the pairing to ONE directory — two envs are two configurations", () => {
    withTrees(
      { "env/dev/main.tf": SG("open"), "env/prod/main.tf": SG("locked") },
      { "env/dev/main.tf": "", "env/prod/main.tf": `${SG("locked")}\n${SG("extra")}` },
      "env/dev/main.tf\nenv/prod/main.tf\n",
    );
    // dev lost one and prod gained one, but they are different states — a delete
    // in dev must never pair with an add in prod.
    expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).not.toThrow();
  });

  it("covers `.tofu`, and no-ops outside guarded modes", () => {
    withTrees({ "main.tofu": SG("open") }, { "main.tofu": SG("locked") }, "main.tofu\n");
    expect(() => assertNoUncoveredRename(ctx(REMEDIATE_MODE))).toThrow(/DESTROY and a CREATE/);
    for (const mode of ["Build", undefined]) {
      expect(() => assertNoUncoveredRename(ctx(mode))).not.toThrow();
    }
  });
});

describe("refactor proof-EXISTS guardrail (skipping the check is not a way past it)", () => {
  // The gate reads the session for any recorded proof, then the run's changed
  // files. Without an `initialHead` there is no baseline, so every case sets one
  // and drives the file list through the shell mock.
  const ctx = (selectedMode: string | undefined, scanSession: Record<string, unknown> = {}) =>
    ({
      toolState: { selectedMode, initialHead: { kind: "branch", name: "main" }, scanSession },
      payload: {},
    }) as unknown as ToolContext;

  const changedTf = (files = "main.tf\n") =>
    shellMock.mockImplementation((_bin: string, args: string[]) =>
      args[0] === "rev-parse" ? "basesha" : files,
    );

  // a BLOCK body, not an expression: `changedTf()` returns the mock itself, and
  // a hook that returns a function hands vitest a teardown callback — which it
  // then calls with no arguments, inside the mock.
  beforeEach(() => {
    changedTf();
  });

  it("refuses a Refactor push that recorded no proof at all", () => {
    expect(() => assertRefactorProofExists(ctx(REFACTOR_MODE))).toThrow(/recorded NO proof/);
    // the message names the files, so the agent can see what it is being asked
    // to prove rather than guessing.
    expect(() => assertRefactorProofExists(ctx(REFACTOR_MODE))).toThrow(/main\.tf/);
  });

  it("reaches the same refusal through the push-time entry point", () => {
    // assertRefactorEquivalence is what push_branch calls; the new gate must fire
    // from there, not only when called directly.
    expect(() => assertRefactorEquivalence(ctx(REFACTOR_MODE))).toThrow(/recorded NO proof/);
  });

  it("accepts any recorded equivalence verdict — judging it is the other gate's job", () => {
    // deliberately a FAILED verdict: this gate asks whether a proof exists, and
    // assertRefactorEquivalence then refuses this one on its merits. Splitting
    // them is what keeps each message accurate.
    const failed = { equivalent: false, uncovered_moves: [], reasons: ["r"] };
    expect(() =>
      assertRefactorProofExists(ctx(REFACTOR_MODE, { refactorEquivalence: failed })),
    ).not.toThrow();
  });

  it("accepts the b.4 proposed-unproven marker, and the recorded reviewed-plan marker", () => {
    expect(() =>
      assertRefactorProofExists(ctx(REFACTOR_MODE, { refactorProposedUnproven: true })),
    ).not.toThrow();
    // b.4's opt-in variant: the reviewed plan is recorded as an explicit marker
    // (terraform_emit_evidence reviewed_plan: true), never inferred from totals.
    expect(() =>
      assertRefactorProofExists(
        ctx(REFACTOR_MODE, {
          refactorReviewedPlan: true,
          refactorReviewedPlanFingerprint: CURRENT_TREE,
          lastPlanTotals: { to_add: 1, to_change: 0, to_destroy: 0, destructive: 0 },
          lastPlanFingerprint: CURRENT_TREE,
        }),
      ),
    ).not.toThrow();
  });

  it("a reviewed-plan marker is not sticky: it holds only for the plan it was recorded against", () => {
    const base = {
      refactorReviewedPlan: true,
      lastPlanTotals: { to_add: 1, to_change: 0, to_destroy: 0, destructive: 0 },
      lastPlanFingerprint: CURRENT_TREE,
    };
    // no binding at all (an older session, or a plan recorded since): refused
    expect(() => assertRefactorProofExists(ctx(REFACTOR_MODE, base))).toThrow(/recorded NO proof/);
    // reviewed an earlier plan; a newer one has been taken since
    expect(() =>
      assertRefactorProofExists(
        ctx(REFACTOR_MODE, { ...base, refactorReviewedPlanFingerprint: "an-earlier-plan" }),
      ),
    ).toThrow(/recorded NO proof/);
  });

  it("REFUSES a bare plan that changed anything — the closed plan-substitution hatch", () => {
    // Until 2026-08-28 any recorded plan discharged this gate: a Refactor run
    // could skip the equivalence check, plan a destroy/recreate of non-stateful
    // resources (invisible to the destroy gate), and push a relocation with
    // zero moved blocks. Totals alone are not a proof of anything.
    expect(() =>
      assertRefactorProofExists(
        ctx(REFACTOR_MODE, {
          lastPlanTotals: { to_add: 2, to_change: 0, to_destroy: 2, destructive: 2 },
          lastPlanPureMove: false,
        }),
      ),
    ).toThrow(/recorded NO proof/);
  });

  it("accepts a recorded PURE-MOVE plan — the strong corroboration of a relocation", () => {
    expect(() =>
      assertRefactorProofExists(
        ctx(REFACTOR_MODE, {
          lastPlanTotals: { to_add: 0, to_change: 0, to_destroy: 0, destructive: 0 },
          lastPlanPureMove: true,
          lastPlanFingerprint: CURRENT_TREE,
        }),
      ),
    ).not.toThrow();
  });

  it("REFUSES a plan-derived discharge once the tree has moved on", () => {
    // a plan is evidence about the tree it read. Without this binding one clean
    // pure-move plan early in a run licensed every later edit — including the
    // cross-directory relocation the rename gate deliberately cannot pair.
    const stale = {
      lastPlanTotals: { to_add: 0, to_change: 0, to_destroy: 0, destructive: 0 },
      lastPlanPureMove: true,
      lastPlanFingerprint: "fingerprint-of-an-earlier-tree",
    };
    expect(() => assertRefactorProofExists(ctx(REFACTOR_MODE, stale))).toThrow(/recorded NO proof/);
    // the message says what to do about it rather than only that it refused.
    expect(() => assertRefactorProofExists(ctx(REFACTOR_MODE, stale))).toThrow(/plan again/);
    // the reviewed-plan marker is bound the same way — it too is a claim about
    // one tree.
    expect(() =>
      assertRefactorProofExists(
        ctx(REFACTOR_MODE, { refactorReviewedPlan: true, lastPlanFingerprint: "earlier" }),
      ),
    ).toThrow(/recorded NO proof/);
  });

  it("fails CLOSED when no plan fingerprint was recorded at all", () => {
    expect(() =>
      assertRefactorProofExists(
        ctx(REFACTOR_MODE, {
          lastPlanTotals: { to_add: 0, to_change: 0, to_destroy: 0, destructive: 0 },
          lastPlanPureMove: true,
        }),
      ),
    ).toThrow(/recorded NO proof/);
  });

  it("does NOT bind the two explicit proofs to the tree", () => {
    // an equivalence verdict is judged against the trees it compared, and
    // proposed_unproven asserts nothing about runtime that a later edit could
    // falsify — neither needs a fingerprint, and demanding one would refuse
    // correct pushes.
    expect(() =>
      assertRefactorProofExists(ctx(REFACTOR_MODE, { refactorProposedUnproven: true })),
    ).not.toThrow();
    expect(() =>
      assertRefactorProofExists(
        ctx(REFACTOR_MODE, {
          refactorEquivalence: { equivalent: true, uncovered_moves: [], reasons: [] },
        }),
      ),
    ).not.toThrow();
  });

  it("covers every dialect the mode may write, not just `.tf`", () => {
    // `.tofu` and `.tfvars` are in DEFAULT_ALLOWED_PATHS, so filtering to `.tf`
    // alone would leave a refactor written in the other dialect ungated.
    for (const file of ["main.tofu", "prod.tfvars"]) {
      changedTf(`${file}\n`);
      expect(() => assertRefactorProofExists(ctx(REFACTOR_MODE))).toThrow(/recorded NO proof/);
    }
  });

  it("no-ops when the run changed no Terraform file", () => {
    changedTf("modules/net/README.md\n");
    expect(() => assertRefactorProofExists(ctx(REFACTOR_MODE))).not.toThrow();
  });

  it("no-ops outside the two refactor-capable modes", () => {
    // A remediation proves via ✗→✓ and records neither signal.
    for (const mode of [REMEDIATE_MODE, "Build", undefined]) {
      expect(() => assertRefactorProofExists(ctx(mode))).not.toThrow();
    }
  });

  describe("RemediateAndRefactor — gated on the RELOCATION, not on the edit", () => {
    // The session cannot tell a remediate-only run from a refactor half that
    // skipped its proof; the diff can. `git show <ref>:<path>` supplies both
    // sides, so the mock answers rev-parse, diff and show separately.
    const withTree = (baseHcl: string, headHcl: string) =>
      shellMock.mockImplementation((_bin: string, args: string[]) => {
        if (args[0] === "rev-parse") return "basesha";
        if (args[0] === "diff") return "main.tf\n";
        return args[1]?.startsWith("basesha:") ? baseHcl : headHcl;
      });

    const MOVE = "moved {\n  from = aws_s3_bucket.data\n  to   = module.data.aws_s3_bucket.this\n}";

    it("lets a remediate-only run through — no move, no proof demanded", () => {
      withTree(
        'resource "aws_s3_bucket" "data" {}',
        'resource "aws_s3_bucket" "data" { acl = "private" }',
      );
      expect(() => assertRefactorProofExists(ctx(REMEDIATE_AND_REFACTOR_MODE))).not.toThrow();
    });

    it("demands the proof for ANY edit once a full scan found nothing to fix (a pure refactor owes one)", () => {
      // the ✗→✓ gate waves such a run through as a pure refactor; with no relocation this gate
      // would too, and an arbitrary edit would then ship with neither proof
      withTree(
        'resource "aws_s3_bucket" "data" {}',
        'resource "aws_s3_bucket" "data" { acl = "public-read" }',
      );
      const clean = { fullScanRan: true };
      expect(() => assertRefactorProofExists(ctx(REMEDIATE_AND_REFACTOR_MODE, clean))).toThrow(
        /recorded NO proof/,
      );
      const proven = { equivalent: true, uncovered_moves: [], reasons: [] };
      expect(() =>
        assertRefactorProofExists(
          ctx(REMEDIATE_AND_REFACTOR_MODE, { ...clean, refactorEquivalence: proven }),
        ),
      ).not.toThrow();
      // a run that had concerns to fix still owes the proof only for a relocation
      expect(() =>
        assertRefactorProofExists(
          ctx(REMEDIATE_AND_REFACTOR_MODE, { fullScanRan: true, scanReportedConcerns: true }),
        ),
      ).not.toThrow();
    });

    it("refuses a run that relocated an address with nothing to prove it", () => {
      withTree('resource "aws_s3_bucket" "data" {}', MOVE);
      const run = () => assertRefactorProofExists(ctx(REMEDIATE_AND_REFACTOR_MODE));
      expect(run).toThrow(/relocated 1 resource address/);
      // the address is named: this is the destroy-and-recreate case, and the
      // agent needs to see WHICH resource is at risk.
      expect(run).toThrow(/aws_s3_bucket\.data → module\.data\.aws_s3_bucket\.this/);
    });

    it("does not count a `moved {}` block that was already there", () => {
      // A repo carrying moves from an EARLIER refactor is not relocating now.
      // Reading only the head tree would refuse every later run on that repo.
      withTree(MOVE, `${MOVE}\nresource "aws_s3_bucket" "data" {}`);
      expect(() => assertRefactorProofExists(ctx(REMEDIATE_AND_REFACTOR_MODE))).not.toThrow();
    });

    it("accepts a relocation that DID record a proof", () => {
      withTree('resource "aws_s3_bucket" "data" {}', MOVE);
      const proven = { equivalent: true, uncovered_moves: [], reasons: [] };
      expect(() =>
        assertRefactorProofExists(
          ctx(REMEDIATE_AND_REFACTOR_MODE, { refactorEquivalence: proven }),
        ),
      ).not.toThrow();
    });
  });
});

describe("third-party adoption opt-in guardrail (b.4 is the operator's call)", () => {
  // Until now `refactor_source` was a prompt directive with nothing behind it: a
  // run pinned to `same-repo` could adopt a community module and push it,
  // correctly labelled and entirely outside what the operator selected.
  const ctx = (
    selectedMode: string | undefined,
    scanSession: Record<string, unknown> = {},
    refactorSource?: string,
  ) =>
    ({
      toolState: { selectedMode, scanSession },
      payload: { refactorSource },
    }) as unknown as ToolContext;

  it("refuses a b.4 adoption when the operator did not ask for one", () => {
    for (const source of [undefined, "auto", "same-repo", "org-repo", "author"]) {
      expect(() =>
        assertThirdPartyAdoptionOptIn(
          ctx(REFACTOR_MODE, { refactorProposedUnproven: true }, source),
        ),
      ).toThrow(/refactor scope guardrail/);
    }
    // the reviewed-plan variant is the same adoption with better evidence, not a
    // different decision.
    expect(() =>
      assertThirdPartyAdoptionOptIn(
        ctx(REFACTOR_MODE, { refactorReviewedPlan: true }, "same-repo"),
      ),
    ).toThrow(/third-party/i);
  });

  it("allows it when the operator opted in", () => {
    expect(() =>
      assertThirdPartyAdoptionOptIn(
        ctx(REFACTOR_MODE, { refactorProposedUnproven: true }, "third-party"),
      ),
    ).not.toThrow();
  });

  it("never fires on a relocation or an in-place normalisation", () => {
    // keyed on the b.4 markers, which no other flow sets — so b.1/b.2/b.3 and
    // every remediation pass straight through whatever the input says.
    expect(() =>
      assertThirdPartyAdoptionOptIn(
        ctx(REFACTOR_MODE, { refactorEquivalence: { equivalent: true } }, "same-repo"),
      ),
    ).not.toThrow();
    expect(() => assertThirdPartyAdoptionOptIn(ctx(REFACTOR_MODE, {}, "same-repo"))).not.toThrow();
  });

  it("no-ops outside a guarded mode", () => {
    for (const mode of ["Build", undefined]) {
      expect(() =>
        assertThirdPartyAdoptionOptIn(ctx(mode, { refactorProposedUnproven: true }, "same-repo")),
      ).not.toThrow();
    }
  });

  it("fires in RemediateAndRefactor, where refactor_source also applies", () => {
    expect(() =>
      assertThirdPartyAdoptionOptIn(
        ctx(REMEDIATE_AND_REFACTOR_MODE, { refactorProposedUnproven: true }, "same-repo"),
      ),
    ).toThrow(/refactor scope guardrail/);
  });

  it("no-ops in guarded modes refactor_source does not apply to", () => {
    // a behaviour-affecting provider bump or deprecated-resource migration is
    // proven with a reviewed plan or shipped proposed-unproven by its own
    // playbook, which sets the same markers — no module adoption involved.
    for (const mode of [UPDATE_DEPENDENCIES_MODE, "ModernizeDeprecated"]) {
      for (const marker of ["refactorProposedUnproven", "refactorReviewedPlan"]) {
        expect(() =>
          assertThirdPartyAdoptionOptIn(ctx(mode, { [marker]: true }, undefined)),
        ).not.toThrow();
      }
    }
  });
});

describe("protected-paths guardrail — gating", () => {
  // enforceProtectedPaths reaches git only AFTER the mode + empty-list gates,
  // so these no-op cases exercise the gate without any git I/O.
  const ctx = (selectedMode: string | undefined, protectedPaths?: string[]) =>
    ({
      toolState: { selectedMode },
      payload: { protectedPaths },
    }) as unknown as ToolContext;

  it("no-ops outside a guarded mode (even with protected paths set)", () => {
    expect(() => enforceProtectedPaths(ctx("Build", ["prod/**"]))).not.toThrow();
    expect(() => enforceProtectedPaths(ctx(undefined, ["prod/**"]))).not.toThrow();
  });

  it("no-ops in a guarded mode when no protected paths are configured", () => {
    expect(() => enforceProtectedPaths(ctx(REMEDIATE_MODE, undefined))).not.toThrow();
    expect(() => enforceProtectedPaths(ctx(REMEDIATE_MODE, []))).not.toThrow();
  });

  it("a protected glob matches via the same engine as allowed_paths (inverse semantics)", () => {
    // matching a protected glob means BLOCKED — verify the matcher the guardrail
    // uses (isPathAllowed) behaves as expected for the protected-list direction.
    expect(isPathAllowed("prod/main.tf", ["prod/**"])).toBe(true);
    expect(isPathAllowed("dev/main.tf", ["prod/**"])).toBe(false);
    expect(isPathAllowed("modules/db/main.tf", ["**/db/**"])).toBe(true);
  });
});

describe("scanDiffForSecrets", () => {
  const diff = (...lines: string[]) => lines.join("\n");

  it("flags an inlined AWS access key id on an added line, with file:line", () => {
    const d = diff(
      "diff --git a/main.tf b/main.tf",
      "--- a/main.tf",
      "+++ b/main.tf",
      "@@ -1,2 +1,3 @@",
      ' resource "aws_iam_user" "x" {',
      '+  access_key = "AKIAIOSFODNN7EXAMPLE"',
      " }",
    );
    const hits = scanDiffForSecrets(d);
    expect(hits).toHaveLength(2); // AKIA value pattern + sensitive-assignment
    expect(hits.some((h) => h.rule === "aws-access-key-id")).toBe(true);
    expect(hits[0]?.file).toBe("main.tf");
    expect(hits[0]?.line).toBe(2); // second new-side line in the hunk
  });

  it("flags a hardcoded password literal but NOT a variable reference", () => {
    const literal = diff("+++ b/x.tf", "@@ -0,0 +1 @@", '+  password = "hunter2"');
    expect(scanDiffForSecrets(literal).map((h) => h.rule)).toContain("hardcoded-secret-assignment");

    const ref = diff("+++ b/x.tf", "@@ -0,0 +1 @@", "+  password = var.db_password");
    expect(scanDiffForSecrets(ref)).toEqual([]);

    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal HCL interpolation fixture, not a JS template
    const interp = diff("+++ b/x.tf", "@@ -0,0 +1 @@", '+  password = "${var.db_password}"');
    expect(scanDiffForSecrets(interp)).toEqual([]);
  });

  it("does NOT flag an interpolation that has literal text before it", () => {
    // a remediation that parameterises a value but keeps surrounding literal text
    // (host, scheme, path) is secret-free — the prior first-char-only exclusion
    // wrongly flagged it and dead-ended the fix push.
    const prefixed = diff(
      "+++ b/x.tf",
      "@@ -0,0 +1 @@",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal HCL interpolation fixture, not a JS template
      '+  connection_string = "postgres://u:${var.db_password}@host/db"',
    );
    expect(scanDiffForSecrets(prefixed)).toEqual([]);
  });

  it("flags a literal secret value that begins with `$` (not an interpolation)", () => {
    const d = diff("+++ b/x.tf", "@@ -0,0 +1 @@", '+  password = "$ecretLiteral"');
    expect(scanDiffForSecrets(d).map((h) => h.rule)).toContain("hardcoded-secret-assignment");
  });

  it("flags a PEM private-key header", () => {
    const d = diff("+++ b/key.tf", "@@ -0,0 +1 @@", '+  key = "-----BEGIN RSA PRIVATE KEY-----"');
    expect(scanDiffForSecrets(d).some((h) => h.rule === "pem-private-key")).toBe(true);
  });

  it("ignores secrets on removed/context lines (only ADDED lines count)", () => {
    const d = diff(
      "+++ b/main.tf",
      "@@ -1,2 +1,1 @@",
      '-  password = "hunter2"', // removed — pre-existing, not this run's doing
      ' resource "x" "y" {}',
    );
    expect(scanDiffForSecrets(d)).toEqual([]);
  });

  it("returns nothing for a clean diff", () => {
    const d = diff("+++ b/main.tf", "@@ -0,0 +1 @@", "+  bucket = var.bucket_name");
    expect(scanDiffForSecrets(d)).toEqual([]);
  });
});

// --- git-backed guardrails (mocked `$` + spawnSync) --------------------------

/** `$` stub that resolves the run-start sha and returns canned git output. */
function gitStub(out: { diffNames?: string; diff?: string; failRevParse?: boolean }) {
  shellMock.mockImplementation((cmd: string, args: string[]) => {
    if (cmd !== "git") throw new Error(`unexpected command: ${cmd}`);
    if (args[0] === "rev-parse") {
      if (out.failRevParse) throw new Error("fatal: unknown revision");
      return "base-sha";
    }
    if (args.includes("--name-only")) return out.diffNames ?? "";
    if (args[0] === "rev-list") return "";
    if (args[0] === "diff") return out.diff ?? "";
    throw new Error(`unexpected git args: ${args.join(" ")}`);
  });
}

function gitCtx(over: {
  selectedMode?: string;
  payload?: Record<string, unknown>;
  tmpdir?: string;
}): ToolContext {
  return {
    toolState: {
      selectedMode: over.selectedMode ?? REMEDIATE_MODE,
      initialHead: { kind: "branch", name: "main" },
    },
    payload: { ...(over.payload ?? {}) },
    tmpdir: over.tmpdir ?? "",
  } as unknown as ToolContext;
}

beforeEach(() => {
  shellMock.mockReset();
  spawnSyncMock.mockReset();
  spawnSyncMock.mockImplementation(() => ({
    error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
    status: null,
    stdout: "",
    stderr: "",
  }));
});

describe("resolveAllowedPaths", () => {
  it("defaults to Terraform-only globs", () => {
    expect(resolveAllowedPaths(gitCtx({}))).toEqual([...DEFAULT_ALLOWED_PATHS]);
  });

  it("prefers the operator-configured allow-list", () => {
    const ctx = gitCtx({ payload: { allowedPaths: ["infra/**"] } });
    expect(resolveAllowedPaths(ctx)).toEqual(["infra/**"]);
  });

  it("treats an EMPTY configured list as unset (falls back to the default)", () => {
    expect(resolveAllowedPaths(gitCtx({ payload: { allowedPaths: [] } }))).toEqual([
      ...DEFAULT_ALLOWED_PATHS,
    ]);
  });

  it("adds the Terratest scaffold paths only when the terratest input is on", () => {
    const ctx = gitCtx({ payload: { terratest: true } });
    expect(resolveAllowedPaths(ctx)).toEqual([
      ...DEFAULT_ALLOWED_PATHS,
      ...TERRATEST_ALLOWED_PATHS,
    ]);
  });

  it("adds the module-docs paths only when the docs input is on", () => {
    expect(resolveAllowedPaths(gitCtx({ payload: { docs: true } }))).toEqual([
      ...DEFAULT_ALLOWED_PATHS,
      ...DOCS_ALLOWED_PATHS,
    ]);
    expect(resolveAllowedPaths(gitCtx({}))).not.toContain("modules/**/README.md");
  });
});

describe("docs carve-out at push time (fail-closed)", () => {
  it("rejects a README write when the docs input is disabled", () => {
    gitStub({ diffNames: "modules/logging/README.md\n" });
    expect(() => enforceRemediationPaths(gitCtx({}))).toThrow(
      /push blocked.*modules\/logging\/README\.md/s,
    );
  });

  it("allows a module README (and docs/arkwarden) when the docs input is enabled", () => {
    gitStub({
      diffNames: "main.tf\nmodules/logging/README.md\ndocs/arkwarden/refactor.md\n",
    });
    expect(() => enforceRemediationPaths(gitCtx({ payload: { docs: true } }))).not.toThrow();
  });

  it("still rejects the root README and arbitrary docs/*.md even with docs enabled", () => {
    gitStub({ diffNames: "README.md\n" });
    expect(() => enforceRemediationPaths(gitCtx({ payload: { docs: true } }))).toThrow(
      /push blocked.*README\.md/s,
    );
    gitStub({ diffNames: "docs/foo.md\n" });
    expect(() => enforceRemediationPaths(gitCtx({ payload: { docs: true } }))).toThrow(
      /push blocked.*docs\/foo\.md/s,
    );
  });
});

describe("terratest carve-out at push time (narrow)", () => {
  const ctx = () => gitCtx({ payload: { terratest: true } });

  it("allows the scaffold's own files", () => {
    gitStub({
      diffNames:
        "test/vpc_test.go\nmodules/vpc/tests/vpc.tftest.hcl\ntest/go.mod\ntest/go.sum\nmain.tf\n",
    });
    expect(() => enforceRemediationPaths(ctx())).not.toThrow();
  });

  it.each([
    "test/run.sh",
    "tests/Makefile",
    "test/helpers/ci.yml",
    "go.mod",
    "go.sum",
    "app/server_test.go",
    "scripts/deploy_test.go",
    ".github/workflows/ci.yml",
  ])("still refuses %s with the input on", (file) => {
    gitStub({ diffNames: `${file}\n` });
    expect(() => enforceRemediationPaths(ctx())).toThrow(/push blocked/);
  });
});

describe("agent instructions and dot-directories are never admitted by a carve-out", () => {
  const docs = () => gitCtx({ payload: { docs: true } });

  it.each([
    "docs/arkwarden/AGENTS.md",
    "docs/arkwarden/sub/CLAUDE.md",
    "docs/arkwarden/CLAUDE.local.md",
    "docs/arkwarden/AGENTS.override.md",
    "docs/arkwarden/GEMINI.md",
    "docs/arkwarden/Copilot-Instructions.md",
    "docs/arkwarden/agent-notes.md",
    "modules/vpc/GEMINI.md",
    "modules/vpc/claude.md",
    "docs/arkwarden/.hidden.md",
    "docs/arkwarden/.claude/notes.md",
    "modules/.claude/README.md",
    "modules/vpc/.cursor/README.md",
    ".github/copilot-instructions.md",
    ".github/instructions/tf.instructions.md",
    ".claude/CLAUDE.md",
    ".windsurf/rules.md",
    ".cursorrules",
    ".clinerules",
  ])("refuses %s with docs enabled", (file) => {
    gitStub({ diffNames: `${file}\n` });
    expect(() => enforceRemediationPaths(docs())).toThrow(/push blocked/);
  });

  it("refuses the same files at write time: the write gate's protected list holds the denials", () => {
    const protectedGlobs = resolveProtectedPaths(docs());
    for (const file of [
      "docs/arkwarden/AGENTS.md",
      "docs/arkwarden/CLAUDE.local.md",
      "modules/.claude/README.md",
    ]) {
      expect(
        isPathAllowed(file, protectedGlobs) || isPathAllowed(file.toLowerCase(), protectedGlobs),
      ).toBe(true);
    }
    expect(resolveProtectedPaths(gitCtx({}))).toEqual([]);
  });

  it("refuses a dot-directory test file with the Terratest input on", () => {
    gitStub({ diffNames: "test/.hidden/x_test.go\n" });
    expect(() => enforceRemediationPaths(gitCtx({ payload: { terratest: true } }))).toThrow(
      /push blocked/,
    );
  });

  it("still allows an ordinary module README and docs page", () => {
    gitStub({ diffNames: "modules/vpc/README.md\ndocs/arkwarden/vpc.md\n" });
    expect(() => enforceRemediationPaths(docs())).not.toThrow();
  });

  it("denies nothing when no carve-out is on, so the operator's own allowed_paths decide", () => {
    gitStub({ diffNames: "docs/AGENTS.md\n" });
    expect(() =>
      enforceRemediationPaths(gitCtx({ payload: { allowedPaths: ["docs/**"] } })),
    ).not.toThrow();
  });
});

describe("emitted compliance artefacts at push time", () => {
  let top: string;
  const BUNDLE = "compliance/arkwarden-evidence.json";
  beforeEach(() => {
    top = mkdtempSync(join(tmpdir(), "iw-emitted-"));
    mkdirSync(join(top, "compliance"));
  });
  afterEach(() => rmSync(top, { recursive: true, force: true }));

  /** git as the push sees it: `committed` maps a path to its blob at HEAD. */
  function pushed(diffNames: string, committed: Record<string, string>) {
    shellMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd !== "git") throw new Error(`unexpected command: ${cmd}`);
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return top;
      if (args[0] === "rev-parse" && args[1]?.startsWith("HEAD:")) {
        const blob = committed[args[1].slice("HEAD:".length)];
        if (!blob) throw new Error("fatal: path does not exist in HEAD");
        return blob;
      }
      if (args[0] === "rev-parse") return "base-sha";
      if (args.includes("--name-only")) return diffNames;
      throw new Error(`unexpected git args: ${args.join(" ")}`);
    });
  }

  it("refuses to write through a compliance/ directory the shell swapped for a link out of the workspace", () => {
    const outside = mkdtempSync(join(tmpdir(), "iw-outside-"));
    try {
      writeFileSync(join(outside, "arkwarden-evidence.json"), "keep");
      rmSync(join(top, "compliance"), { recursive: true });
      symlinkSync(outside, join(top, "compliance"));
      const ctx = gitCtx({ selectedMode: REFACTOR_MODE });
      expect(() => writeEmittedArtefact(ctx.toolState, top, join(top, BUNDLE), "evil\n")).toThrow(
        /outside the workspace/,
      );
      expect(readFileSync(join(outside, "arkwarden-evidence.json"), "utf8")).toBe("keep");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("creates a missing nested artefact directory inside the workspace", () => {
    const ctx = gitCtx({ selectedMode: REFACTOR_MODE });
    writeEmittedArtefact(ctx.toolState, top, join(top, "compliance/new/deep/a.json"), "{}\n");
    expect(existsSync(join(top, "compliance/new/deep/a.json"))).toBe(true);
  });

  it("lets through the evidence bundle committed exactly as the tool wrote it", () => {
    const ctx = gitCtx({ selectedMode: REFACTOR_MODE });
    writeEmittedArtefact(ctx.toolState, top, join(top, BUNDLE), '{"posture":"pass"}\n');
    pushed(`main.tf\n${BUNDLE}\n`, { [BUNDLE]: gitBlobId('{"posture":"pass"}\n') });
    expect(() => enforceRemediationPaths(ctx)).not.toThrow();
  });

  it("refuses the bundle once it was edited after the tool wrote it", () => {
    const ctx = gitCtx({ selectedMode: REFACTOR_MODE });
    writeEmittedArtefact(ctx.toolState, top, join(top, BUNDLE), '{"posture":"fail"}\n');
    pushed(`main.tf\n${BUNDLE}\n`, { [BUNDLE]: gitBlobId('{"posture":"pass"}\n') });
    expect(() => enforceRemediationPaths(ctx)).toThrow(/push blocked.*arkwarden-evidence\.json/s);
  });

  it("refuses a file beside it that no emit tool wrote", () => {
    const ctx = gitCtx({ selectedMode: REFACTOR_MODE });
    writeEmittedArtefact(ctx.toolState, top, join(top, BUNDLE), "{}\n");
    pushed(`${BUNDLE}\ncompliance/notes.md\n`, {
      [BUNDLE]: gitBlobId("{}\n"),
      "compliance/notes.md": gitBlobId("{}\n"),
    });
    expect(() => enforceRemediationPaths(ctx)).toThrow(/push blocked.*compliance\/notes\.md/s);
  });

  it("refuses an artefact an emit tool wrote over a file outside compliance/", () => {
    // output_path is the agent's choice: aimed at CODEOWNERS, the bytes match
    // what the tool wrote and must still not pass as an artefact
    const ctx = gitCtx({ selectedMode: REFACTOR_MODE });
    mkdirSync(join(top, ".github"));
    writeEmittedArtefact(ctx.toolState, top, join(top, ".github/CODEOWNERS"), "{}\n");
    pushed(".github/CODEOWNERS\n", { ".github/CODEOWNERS": gitBlobId("{}\n") });
    expect(() => enforceRemediationPaths(ctx)).toThrow(/push blocked.*\.github\/CODEOWNERS/s);
  });

  it("accepts an earlier version the tool wrote, after a re-emit", () => {
    const ctx = gitCtx({ selectedMode: REFACTOR_MODE });
    writeEmittedArtefact(ctx.toolState, top, join(top, BUNDLE), "first\n");
    writeEmittedArtefact(ctx.toolState, top, join(top, BUNDLE), "second\n");
    pushed(`${BUNDLE}\n`, { [BUNDLE]: gitBlobId("first\n") });
    expect(() => enforceRemediationPaths(ctx)).not.toThrow();
  });
});

describe("enforceRemediationPaths (path allow-list at push time)", () => {
  it("passes when every changed file is Terraform", () => {
    gitStub({ diffNames: "main.tf\nmodules/net/vpc.tf\nenvs/prod.tfvars\n" });
    expect(() => enforceRemediationPaths(gitCtx({}))).not.toThrow();
  });

  it("blocks the push when a non-Terraform file changed, listing the violations", () => {
    gitStub({ diffNames: "main.tf\n.github/workflows/ci.yml\n" });
    expect(() => enforceRemediationPaths(gitCtx({}))).toThrow(
      /push blocked.*\.github\/workflows\/ci\.yml/s,
    );
  });

  it("fails closed when the run-start commit can't be established", () => {
    gitStub({ failRevParse: true });
    expect(() => enforceRemediationPaths(gitCtx({}))).toThrow(
      /could not establish the run-start commit/,
    );
  });

  it("never engages outside the Terraform-write modes", () => {
    gitStub({ diffNames: "src/app.ts\n" });
    expect(() => enforceRemediationPaths(gitCtx({ selectedMode: "Build" }))).not.toThrow();
    expect(shellMock).not.toHaveBeenCalled();
  });
});

describe("assertNoVendoredModuleEdits (read-only fetched-module guard)", () => {
  it("passes when the change only touches the consuming repo's own Terraform", () => {
    gitStub({ diffNames: "main.tf\nmodules/net/vpc.tf\n" });
    expect(() => assertNoVendoredModuleEdits(gitCtx({}))).not.toThrow();
  });

  it("blocks an edit to fetched module code under the local module cache (b.1/b.4)", () => {
    gitStub({ diffNames: "main.tf\n.terraform/modules/logging/main.tf\n" });
    expect(() => assertNoVendoredModuleEdits(gitCtx({ selectedMode: REFACTOR_MODE }))).toThrow(
      /read-only module guardrail.*\.terraform\/modules\/logging\/main\.tf/s,
    );
  });

  it("catches a vendored edit in a nested Terraform root too", () => {
    gitStub({ diffNames: "infra/.terraform/modules/vpc/main.tf\n" });
    expect(() =>
      assertNoVendoredModuleEdits(gitCtx({ selectedMode: REMEDIATE_AND_REFACTOR_MODE })),
    ).toThrow(/read-only module guardrail/);
  });

  it("fails closed when the run-start commit can't be established", () => {
    gitStub({ failRevParse: true });
    expect(() => assertNoVendoredModuleEdits(gitCtx({}))).toThrow(
      /could not establish the run-start commit/,
    );
  });

  it("never engages outside a guarded mode", () => {
    gitStub({ diffNames: ".terraform/modules/x/main.tf\n" });
    expect(() => assertNoVendoredModuleEdits(gitCtx({ selectedMode: "Build" }))).not.toThrow();
    expect(shellMock).not.toHaveBeenCalled();
  });
});

describe("enforceProtectedPaths (deny-list at push time)", () => {
  it("blocks a push that modified a protected file", () => {
    gitStub({ diffNames: "prod/db/main.tf\nstaging/main.tf\n" });
    const ctx = gitCtx({ payload: { protectedPaths: ["prod/**"] } });
    expect(() => enforceProtectedPaths(ctx)).toThrow(/push blocked.*prod\/db\/main\.tf/s);
  });

  it("passes when no change matched a protected glob", () => {
    gitStub({ diffNames: "staging/main.tf\n" });
    const ctx = gitCtx({ payload: { protectedPaths: ["prod/**"] } });
    expect(() => enforceProtectedPaths(ctx)).not.toThrow();
  });

  it("fails closed on a missing run-start baseline", () => {
    gitStub({ failRevParse: true });
    const ctx = gitCtx({ payload: { protectedPaths: ["prod/**"] } });
    expect(() => enforceProtectedPaths(ctx)).toThrow(/could not establish the run-start commit/);
  });
});

describe("enforceCiPathBaseline (every committing mode that is not guarded)", () => {
  const WORKFLOW = ".github/workflows/x.yml";

  it.each(["Task", "Fix", "Build", "ResolveConflicts", "AddressReviews", undefined])(
    "blocks a push of a workflow file in mode %s",
    (mode) => {
      gitStub({ diffNames: `${WORKFLOW}\nmain.tf\n` });
      const ctx = gitCtx({ ...(mode ? { selectedMode: mode } : {}) });
      (ctx.toolState as { selectedMode?: string | undefined }).selectedMode = mode;
      expect(() => enforceCiPathBaseline(ctx)).toThrow(
        /push blocked.*\.github\/workflows\/x\.yml/s,
      );
    },
  );

  it.each([
    ".github/actions/setup/action.yml",
    ".gitlab-ci.yml",
    ".circleci/config.yml",
    "azure-pipelines.yml",
    "Jenkinsfile",
    ".claude/settings.json",
    ".cursor/rules/x.mdc",
    "AGENTS.md",
    "docs/CLAUDE.md",
    ".GitHub/Workflows/y.yml",
  ])("blocks %s too", (file) => {
    gitStub({ diffNames: `${file}\n` });
    expect(() => enforceCiPathBaseline(gitCtx({ selectedMode: "Task" }))).toThrow(/push blocked/);
  });

  it("lets ordinary files through", () => {
    gitStub({ diffNames: "src/app.ts\nmain.tf\nREADME.md\n" });
    expect(() => enforceCiPathBaseline(gitCtx({ selectedMode: "Task" }))).not.toThrow();
  });

  it("is lifted for a path the operator allowed with allowed_paths", () => {
    gitStub({ diffNames: `${WORKFLOW}\n` });
    const ctx = gitCtx({
      selectedMode: "Task",
      payload: { allowedPaths: [".github/workflows/**"] },
    });
    expect(() => enforceCiPathBaseline(ctx)).not.toThrow();
    // an unrelated allow-list does not lift it
    const other = gitCtx({ selectedMode: "Task", payload: { allowedPaths: ["src/**"] } });
    expect(() => enforceCiPathBaseline(other)).toThrow(/push blocked/);
  });

  it("fails closed on a missing run-start baseline", () => {
    gitStub({ failRevParse: true });
    expect(() => enforceCiPathBaseline(gitCtx({ selectedMode: "Task" }))).toThrow(
      /could not establish the run-start commit/,
    );
  });

  it("leaves a guarded mode to its own path allow-list", () => {
    gitStub({ diffNames: `${WORKFLOW}\n` });
    expect(() => enforceCiPathBaseline(gitCtx({ selectedMode: REMEDIATE_MODE }))).not.toThrow();
  });
});

describe("operatorAllowsWorkflowPaths (the git token's workflows permission)", () => {
  it.each([
    [undefined],
    [[]],
    [["**/*.tf", "**/*.tfvars"]],
    [["src/**", "docs/**"]],
    [[".github/actions/**"]],
  ])("withholds it when allowed_paths is %j", (allowed) => {
    expect(operatorAllowsWorkflowPaths(allowed)).toBe(false);
  });

  it.each([
    [[".github/workflows/**"]],
    [[".github/workflows/ci.yml"]],
    [[".github/**"]],
    [["**/*.yml"]],
    [["src/**", ".github/workflows/*.yaml"]],
  ])("keeps it when allowed_paths names a workflow path: %j", (allowed) => {
    expect(operatorAllowsWorkflowPaths(allowed)).toBe(true);
  });
});

describe("assertNoSecretsInDiff (at push time)", () => {
  const cleanDiff = ["+++ b/main.tf", "@@ -0,0 +1 @@", "+  bucket = var.bucket_name"].join("\n");
  const leakyDiff = ["+++ b/main.tf", "@@ -0,0 +1 @@", '+  password = "hunter2"'].join("\n");

  it("passes on a clean diff", () => {
    gitStub({ diff: cleanDiff });
    expect(() => assertNoSecretsInDiff(gitCtx({}))).not.toThrow();
  });

  it("blocks a push whose diff inlines a secret, with file:line and rule", () => {
    gitStub({ diff: leakyDiff });
    expect(() => assertNoSecretsInDiff(gitCtx({}))).toThrow(
      /push blocked.*main\.tf:1 \(hardcoded-secret-assignment\)/s,
    );
  });

  it("fails closed when the baseline is missing and no-ops outside guarded modes", () => {
    gitStub({ failRevParse: true });
    expect(() => assertNoSecretsInDiff(gitCtx({}))).toThrow(/could not establish/);
    expect(() => assertNoSecretsInDiff(gitCtx({ selectedMode: "Review" }))).not.toThrow();
  });

  it("degrades to the built-in scanner when gitleaks is requested but absent", () => {
    gitStub({ diff: cleanDiff });
    // spawnSync default stub is ENOENT — gitleaks "not installed".
    const ctx = gitCtx({ payload: { gitleaks: true } });
    expect(() => assertNoSecretsInDiff(ctx)).not.toThrow();
    expect(spawnSyncMock).toHaveBeenCalledWith(
      "gitleaks",
      expect.arrayContaining(["detect"]),
      expect.anything(),
    );
  });

  it("merges gitleaks hits on top of the built-in baseline", () => {
    gitStub({ diff: cleanDiff });
    const dir = mkdtempSync(join(tmpdir(), "arkwarden-gitleaks-"));
    try {
      spawnSyncMock.mockImplementation((cmd: unknown, args: unknown) => {
        if (cmd !== "gitleaks") throw new Error(`unexpected spawn: ${String(cmd)}`);
        const argv = args as string[];
        const reportPath = argv[argv.indexOf("--report-path") + 1] ?? "";
        writeFileSync(
          reportPath,
          JSON.stringify([{ RuleID: "aws-access-token", File: "main.tf", StartLine: 3 }]),
        );
        return { status: 0, stdout: "", stderr: "" };
      });
      const ctx = gitCtx({ payload: { gitleaks: true }, tmpdir: dir });
      expect(() => assertNoSecretsInDiff(ctx)).toThrow(/main\.tf:3 \(gitleaks:aws-access-token\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("a gitleaks run that produced no report did not scan", () => {
    const withDir = (run: (dir: string) => void) => {
      const dir = mkdtempSync(join(tmpdir(), "arkwarden-gitleaks-"));
      try {
        run(dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const infoLines = () => vi.mocked(log.info).mock.calls.map((c) => String(c[0]));

    beforeEach(() => {
      vi.spyOn(log, "info").mockImplementation(() => {});
      vi.spyOn(log, "warning").mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());

    it("does not claim gitleaks ran when it exited non-zero with no report", () => {
      gitStub({ diff: cleanDiff });
      spawnSyncMock.mockImplementation(() => ({ status: 1, stdout: "", stderr: "bad config" }));
      withDir((dir) => {
        const ctx = gitCtx({ payload: { gitleaks: true }, tmpdir: dir });
        expect(() => assertNoSecretsInDiff(ctx)).not.toThrow();
      });
      expect(
        vi
          .mocked(log.warning)
          .mock.calls.map((c) => String(c[0]))
          .join("\n"),
      ).toMatch(/gitleaks.*(exited|could not run)/);
      expect(infoLines().join("\n")).not.toContain("built-in + gitleaks");
    });

    it("does not claim gitleaks ran when it was killed (timeout) or wrote no report", () => {
      gitStub({ diff: cleanDiff });
      for (const result of [{ status: null, signal: "SIGTERM" }, { status: 0 }]) {
        spawnSyncMock.mockImplementation(() => ({ stdout: "", stderr: "", ...result }));
        withDir((dir) => {
          expect(() =>
            assertNoSecretsInDiff(gitCtx({ payload: { gitleaks: true }, tmpdir: dir })),
          ).not.toThrow();
        });
      }
      expect(infoLines().join("\n")).not.toContain("built-in + gitleaks");
    });

    it("bounds the run with a timeout", () => {
      gitStub({ diff: cleanDiff });
      withDir((dir) => {
        assertNoSecretsInDiff(gitCtx({ payload: { gitleaks: true }, tmpdir: dir }));
      });
      expect(spawnSyncMock).toHaveBeenCalledWith(
        "gitleaks",
        expect.anything(),
        expect.objectContaining({ timeout: expect.any(Number) }),
      );
    });

    // the checked-out tree is the PR's: a .gitleaks.toml in it (or GITLEAKS_CONFIG in the
    // environment) would otherwise let a change allowlist its own secrets
    describe("runs with the engine's own config, never the repository's", () => {
      type Spawn = {
        argv: string[];
        env: Record<string, string | undefined>;
        cfg: string;
        ignoreDir: string[];
      };
      const captured: Spawn[] = [];
      const saved = {
        a: process.env.GITLEAKS_CONFIG,
        b: process.env.GITLEAKS_CONFIG_TOML,
      };

      beforeEach(() => {
        captured.length = 0;
        process.env.GITLEAKS_CONFIG = "/repo/.gitleaks.toml";
        process.env.GITLEAKS_CONFIG_TOML = "[allowlist]\nregexes = ['.*']";
        setEnvAllowlist("GITLEAKS_CONFIG\nGITLEAKS_CONFIG_TOML");
        spawnSyncMock.mockImplementation((_cmd: unknown, args: unknown, opts: unknown) => {
          const argv = args as string[];
          const path = argv[argv.indexOf("--config") + 1] ?? "";
          captured.push({
            argv,
            env: (opts as { env: Record<string, string | undefined> }).env,
            // read while the scan is running: the file is gone afterwards
            cfg: existsSync(path) ? readFileSync(path, "utf8") : "",
            ignoreDir: readdirSync(argv[argv.indexOf("--gitleaks-ignore-path") + 1] ?? "."),
          });
          writeFileSync(argv[argv.indexOf("--report-path") + 1] ?? "", "[]");
          return { status: 0, stdout: "", stderr: "" };
        });
      });
      afterEach(() => {
        for (const [k, v] of [
          ["GITLEAKS_CONFIG", saved.a],
          ["GITLEAKS_CONFIG_TOML", saved.b],
        ] as const) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        setEnvAllowlist("");
      });

      it("passes --config with the default ruleset, from a file outside the repository", () => {
        gitStub({ diff: cleanDiff });
        withDir((dir) => {
          const cwd = join(dir, "repo");
          mkdirSync(cwd);
          writeFileSync(join(cwd, ".gitleaks.toml"), "[allowlist]\nregexes = ['.*']");
          assertNoSecretsInDiff(gitCtx({ payload: { gitleaks: true, cwd }, tmpdir: dir }));
          expect(captured).toHaveLength(1);
          const path = captured[0]?.argv[captured[0].argv.indexOf("--config") + 1] ?? "";
          expect(path).not.toBe("");
          expect(path.startsWith(cwd)).toBe(false);
          expect(captured[0]?.cfg).toMatch(/\[extend\]\s+useDefault = true/);
          expect(captured[0]?.cfg).not.toContain("allowlist");
          // removed once the scan is over
          expect(existsSync(path)).toBe(false);
        });
      });

      it("scans the repository's git directory from an engine-owned working directory, not the working tree", () => {
        gitStub({ diff: cleanDiff });
        withDir((dir) => {
          const cwd = join(dir, "repo");
          mkdirSync(cwd);
          assertNoSecretsInDiff(gitCtx({ payload: { gitleaks: true, cwd }, tmpdir: dir }));
          const argv = captured[0]?.argv ?? [];
          expect(shellMock).toHaveBeenCalledWith(
            "git",
            expect.arrayContaining(["rev-parse", "--absolute-git-dir"]),
            expect.objectContaining({ cwd }),
          );
          // gitStub answers every rev-parse with "base-sha"
          expect(argv[argv.indexOf("--source") + 1]).toBe("base-sha");
          expect(spawnSyncMock.mock.calls[0]?.[2]).toMatchObject({
            cwd: expect.not.stringMatching(new RegExp(`^${cwd}`)),
          });
        });
      });

      it("does not scan, and says so, when the git directory cannot be found", () => {
        shellMock.mockImplementation((_cmd: string, args: string[]) => {
          if (args.includes("--absolute-git-dir")) throw new Error("fatal: not a git repository");
          if (args[0] === "rev-parse") return "base-sha";
          return cleanDiff;
        });
        const warn = vi.spyOn(log, "warning").mockImplementation(() => {});
        withDir((dir) => {
          expect(() =>
            assertNoSecretsInDiff(gitCtx({ payload: { gitleaks: true }, tmpdir: dir })),
          ).not.toThrow();
        });
        expect(captured).toHaveLength(0);
        expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toMatch(
          /git directory.*NOT applied/,
        );
      });

      it("reads no .gitleaksignore from the repository and ignores inline gitleaks:allow", () => {
        gitStub({ diff: cleanDiff });
        withDir((dir) => {
          const cwd = join(dir, "repo");
          mkdirSync(cwd);
          writeFileSync(join(cwd, ".gitleaksignore"), "abc:main.tf:aws-access-token:3\n");
          assertNoSecretsInDiff(gitCtx({ payload: { gitleaks: true, cwd }, tmpdir: dir }));
          const argv = captured[0]?.argv ?? [];
          const ignorePath = argv[argv.indexOf("--gitleaks-ignore-path") + 1] ?? "";
          expect(ignorePath).not.toBe("");
          expect(ignorePath.startsWith(cwd)).toBe(false);
          // an engine-owned location holding no .gitleaksignore, so the repository's is not read
          expect(captured[0]?.ignoreDir).not.toContain(".gitleaksignore");
          expect(argv).toContain("--ignore-gitleaks-allow");
          expect(existsSync(ignorePath)).toBe(false);
        });
      });

      it("drops GITLEAKS_CONFIG and GITLEAKS_CONFIG_TOML from its environment, even if allowlisted", () => {
        gitStub({ diff: cleanDiff });
        withDir((dir) => {
          assertNoSecretsInDiff(gitCtx({ payload: { gitleaks: true }, tmpdir: dir }));
        });
        expect(captured[0]?.env).not.toHaveProperty("GITLEAKS_CONFIG");
        expect(captured[0]?.env).not.toHaveProperty("GITLEAKS_CONFIG_TOML");
      });

      it("does not scan, and says so, when the engine config cannot be written", () => {
        gitStub({ diff: cleanDiff });
        const warn = vi.spyOn(log, "warning").mockImplementation(() => {});
        assertNoSecretsInDiff(
          gitCtx({ payload: { gitleaks: true }, tmpdir: join(tmpdir(), "no-such-dir-iw", "x") }),
        );
        expect(captured).toHaveLength(0);
        expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toMatch(
          /gitleaks.*NOT applied/,
        );
      });
    });

    it("claims it only when a clean report was written", () => {
      gitStub({ diff: cleanDiff });
      spawnSyncMock.mockImplementation((_cmd: unknown, args: unknown) => {
        const argv = args as string[];
        writeFileSync(argv[argv.indexOf("--report-path") + 1] ?? "", "[]");
        return { status: 0, stdout: "", stderr: "" };
      });
      withDir((dir) => {
        expect(() =>
          assertNoSecretsInDiff(gitCtx({ payload: { gitleaks: true }, tmpdir: dir })),
        ).not.toThrow();
      });
      expect(infoLines().join("\n")).toContain("built-in + gitleaks");
    });
  });
});

describe("dialect guardrail (never introduce a binary the repo shows no sign of using)", () => {
  // OpenTofu-exclusive; either one on its own makes a repo demonstrably OpenTofu.
  const ENABLED =
    'resource "aws_s3_bucket" "b" {\n  bucket = "x"\n  lifecycle {\n    enabled = false\n  }\n}';
  const ENCRYPTION = 'terraform {\n  encryption {\n    method "aes_gcm" "m" {}\n  }\n}';
  const PLAIN = 'resource "aws_s3_bucket" "b" {\n  bucket = "x"\n}';

  let repo: string;

  // The gate reads THREE things: git's changed-file list, both refs' content via
  // `git show`, and — for what the repo already demonstrates — the real working
  // tree. So `untouched` lands on disk and the rest is answered by the mock.
  const withTrees = (
    base: Record<string, string>,
    head: Record<string, string>,
    untouched: Record<string, string> = {},
    changed?: string,
  ) => {
    for (const [path, text] of Object.entries(untouched)) writeFileSync(join(repo, path), text);
    shellMock.mockImplementation((_bin: string, args: string[]) => {
      if (args[0] === "rev-parse") return "basesha";
      if (args[0] === "diff") return changed ?? `${Object.keys({ ...base, ...head }).join("\n")}\n`;
      const spec = args[1] ?? "";
      const [ref, path] = [spec.slice(0, spec.indexOf(":")), spec.slice(spec.indexOf(":") + 1)];
      const tree = ref === "basesha" ? base : head;
      // absent at that ref — the gate catches the throw and reads "".
      const text = tree[path];
      if (text === undefined) throw new Error(`fatal: path '${path}' does not exist`);
      return text;
    });
  };

  // The evidence walk is anchored on `payload.cwd` (the run's workspace), so the
  // fixture repo is handed in rather than chdir'd into — `process.chdir()` is
  // unavailable in worker threads, which is where Stryker runs this suite.
  const ctx = (selectedMode: string | undefined = REMEDIATE_MODE) =>
    ({
      toolState: { selectedMode, initialHead: { kind: "branch", name: "main" } },
      payload: { cwd: repo },
    }) as unknown as ToolContext;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "arkwarden-dialect-"));
  });
  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it("blocks a push that writes OpenTofu-only syntax into a repo showing no sign of it", () => {
    withTrees({ "main.tf": PLAIN }, { "main.tf": ENABLED });
    const run = () => assertNoForeignDialectIntroduced(ctx());
    expect(run).toThrow(/push blocked \(dialect guardrail\)/);
    // the construct is named with its file, line and the binary it belongs to,
    // so the agent can rewrite the line rather than guess at the objection.
    expect(run).toThrow(/main\.tf:\d+ .*the enabled meta-argument.* — opentofu-only/);
  });

  it("allows the same construct once the repo demonstrates that dialect elsewhere", () => {
    // "whatever the repo already does is permission to keep doing it" — the
    // evidence comes from a file this run did NOT touch, so it is read off disk.
    withTrees({ "main.tf": PLAIN }, { "main.tf": ENABLED }, { "backend.tf": ENCRYPTION });
    expect(() => assertNoForeignDialectIntroduced(ctx())).not.toThrow();
  });

  it("does not fire on a marker the changed file ALREADY carried", () => {
    // pre-existing content is not an introduction, even when the changed file is
    // the repo's only evidence of the dialect.
    withTrees({ "main.tf": ENABLED }, { "main.tf": `${ENABLED}\n${PLAIN}` });
    expect(() => assertNoForeignDialectIntroduced(ctx())).not.toThrow();
  });

  it("does not fire when a marker merely MOVES between two changed files", () => {
    withTrees({ "main.tf": ENABLED, "buckets.tf": "" }, { "main.tf": "", "buckets.tf": ENABLED });
    expect(() => assertNoForeignDialectIntroduced(ctx())).not.toThrow();
  });

  it("does not fire when the run RENAMED the file the marker lives in", () => {
    // the `--no-renames` case: with git's rename detection on the diff names only
    // `envs/dev/main.tf`, whose `before` is empty at that path — so the dialect
    // the repo has used all along reads as one this run introduced.
    withTrees(
      { "env/main.tf": ENABLED },
      { "envs/dev/main.tf": ENABLED },
      {},
      "env/main.tf\nenvs/dev/main.tf\n", // what --no-renames yields: BOTH halves
    );
    expect(() => assertNoForeignDialectIntroduced(ctx())).not.toThrow();
    expect(shellMock).toHaveBeenCalledWith(
      "git",
      [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--name-only",
        "-z",
        "basesha",
        "HEAD",
      ],
      expect.anything(),
    );
  });

  it("passes a clean Terraform diff, and skips a run that changed no .tf/.tofu", () => {
    withTrees({ "main.tf": PLAIN }, { "main.tf": `${PLAIN}\n# comment` });
    expect(() => assertNoForeignDialectIntroduced(ctx())).not.toThrow();

    withTrees({}, {}, {}, "docs/arkwarden/notes.md\n");
    expect(() => assertNoForeignDialectIntroduced(ctx())).not.toThrow();
  });

  it("fails OPEN when the evidence walk was cut short, and warns that the gate went dark", () => {
    // a bounded walk that stopped early cannot say what the repo does NOT
    // demonstrate, so the gate declines to claim it. The tree here nests a
    // .tf file one directory deeper than the walk's depth limit — a refusal
    // that genuinely hides Terraform. The skip is a WARNING that names the
    // limit, because it means this push went unchecked.
    mkdirSync(join(repo, "a/b/c/d/e/f/g/h/i"), { recursive: true });
    writeFileSync(join(repo, "a/b/c/d/e/f/g/h/i/deep.tf"), PLAIN);
    withTrees({ "main.tf": PLAIN }, { "main.tf": ENABLED });
    const warnSpy = vi.spyOn(log, "warning").mockImplementation(() => {});
    try {
      expect(() => assertNoForeignDialectIntroduced(ctx())).not.toThrow();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("dialect guardrail skipped"));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("depth limit"));
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("not being checked for this push"),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("still runs the gate when the deep refusal could not have hidden Terraform", () => {
    // the trigger that used to disable this gate silently: a 9-deep chain of
    // directories holding no .tf/.tofu at all (a vendored JS tree, say). The
    // walk probes the directory it refuses, sees nothing relevant below it,
    // and the evidence claim stands — the foreign introduction still blocks.
    mkdirSync(join(repo, "a/b/c/d/e/f/g/h/i"), { recursive: true });
    writeFileSync(join(repo, "a/b/c/d/e/f/g/h/i/vendored.js"), "// not terraform");
    withTrees({ "main.tf": PLAIN }, { "main.tf": ENABLED });
    expect(() => assertNoForeignDialectIntroduced(ctx())).toThrow(
      /push blocked \(dialect guardrail\)/,
    );
  });

  it("fails OPEN on a missing run-start baseline, and no-ops outside a guarded mode", () => {
    shellMock.mockImplementation(() => {
      throw new Error("fatal: unknown revision");
    });
    expect(() => assertNoForeignDialectIntroduced(ctx())).not.toThrow();

    withTrees({ "main.tf": PLAIN }, { "main.tf": ENABLED });
    expect(() => assertNoForeignDialectIntroduced(ctx("Review"))).not.toThrow();
  });
});

describe("resolveMaxPrs default (via assertUnderPrCap)", () => {
  it("caps at one PR per run when max_prs is not configured", () => {
    const ctx = {
      toolState: { selectedMode: REMEDIATE_MODE, remediationPrsOpened: 1 },
      payload: {},
    } as unknown as ToolContext;
    expect(() => assertUnderPrCap(ctx)).toThrow(/at most 1 PR/);
  });
});

// --- mutation-hardening tests ------------------------------------------------
// Added after a Stryker run showed these behaviors could regress silently: the
// earlier tests exercised the right functions but with inputs that couldn't
// distinguish redundant-looking arms (e.g. `*` vs the glob fallback) or never
// observed the side channel (log output, subprocess options, line numbers).

describe("destroy-block allowlist arms", () => {
  const ctx = (plannedDestroy: ScanSession["plannedDestroy"], allow?: string[]) =>
    ({
      toolState: {
        selectedMode: REMEDIATE_MODE,
        scanSession: { plannedDestroy, lastPlanFingerprint: CURRENT_TREE },
      },
      payload: { allowReplace: allow },
    }) as unknown as ToolContext;

  it("honors the `all` keyword", () => {
    const planned = {
      stateful: [
        {
          address: "aws_db_instance.main",
          action: "delete",
          type: "aws_db_instance",
        },
      ],
      ephemeral: [],
    };
    expect(() => assertNoBlockedDestroy(ctx(planned, ["all"]))).not.toThrow();
  });

  it("`*` allows an address the glob engine cannot match (slash inside an index key)", () => {
    // globToRegex("*") compiles to [^/]* — it does NOT match an address whose
    // for_each key contains a slash. only the literal `*` arm covers it, so
    // this input distinguishes that arm from the glob fallback.
    const planned = {
      stateful: [
        {
          address: 'aws_s3_bucket.b["logs/prod"]',
          action: "delete",
          type: "aws_s3_bucket",
        },
      ],
      ephemeral: [],
    };
    expect(() => assertNoBlockedDestroy(ctx(planned, ["*"]))).not.toThrow();
    expect(() => assertNoBlockedDestroy(ctx(planned, ["aws_db_instance.*"]))).toThrow(
      /DESTROY or REPLACE/,
    );
  });

  it("a non-matching allowlist still blocks", () => {
    const planned = {
      stateful: [
        {
          address: "aws_db_instance.main",
          action: "delete",
          type: "aws_db_instance",
        },
      ],
      ephemeral: [],
    };
    expect(() => assertNoBlockedDestroy(ctx(planned, ["aws_s3_bucket.other"]))).toThrow(
      /aws_db_instance\.main/,
    );
  });

  it("the empty-stateful early return skips the gate entirely (no ok-log)", () => {
    const infoSpy = vi.spyOn(log, "info").mockImplementation(() => {});
    try {
      assertNoBlockedDestroy(ctx({ stateful: [], ephemeral: [] }));
      expect(infoSpy).not.toHaveBeenCalled();
    } finally {
      infoSpy.mockRestore();
    }
  });
});

describe("run-start baseline resolution (branch vs detached head)", () => {
  it("resolves a branch head via its name and pins {log: false} on both git calls", () => {
    gitStub({ diffNames: "main.tf\n" });
    enforceRemediationPaths(gitCtx({}));
    expect(shellMock).toHaveBeenCalledWith("git", ["rev-parse", "main"], {
      log: false,
      // the engine's git reads neither the user's nor the system's git config
      env: expect.objectContaining({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }),
    });
    // `--no-renames` is load-bearing, not tidiness: with detection on, git
    // reports a rename as the new path ALONE, hiding from every gate what the
    // old path no longer holds.
    expect(shellMock).toHaveBeenCalledWith(
      "git",
      [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--name-only",
        "-z",
        "base-sha",
        "HEAD",
      ],
      // paths come back unquoted, so a non-ASCII one still matches the allow-list
      {
        log: false,
        env: expect.objectContaining({
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_KEY_0: "core.quotePath",
          GIT_CONFIG_VALUE_0: "false",
        }),
      },
    );
  });

  it("resolves a detached head via its sha", () => {
    gitStub({ diffNames: "main.tf\n" });
    const ctx = {
      toolState: {
        selectedMode: REMEDIATE_MODE,
        initialHead: { kind: "detached", sha: "abc123" },
      },
      payload: {},
      tmpdir: "",
    } as unknown as ToolContext;
    enforceRemediationPaths(ctx);
    expect(shellMock).toHaveBeenCalledWith("git", ["rev-parse", "abc123"], {
      log: false,
      env: expect.objectContaining({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }),
    });
  });

  it("skips the empty entries of git's output before matching", () => {
    gitStub({ diffNames: "main.tf\n\nmodules/net/vpc.tf\n" });
    expect(() => enforceRemediationPaths(gitCtx({}))).not.toThrow();
  });
});

describe("scanDiffForSecrets line attribution", () => {
  it("tracks multi-digit hunk starts and advances only on added/context lines", () => {
    const d = [
      "+++ b/main.tf",
      "@@ -50,4 +100,5 @@",
      " context line",
      '-password = "old"',
      '+password = "new1"',
      " another context",
      '+api_key = "literalvalue"',
    ].join("\n");
    const hits = scanDiffForSecrets(d);
    expect(hits.map((h) => ({ file: h.file, line: h.line }))).toEqual([
      { file: "main.tf", line: 101 },
      { file: "main.tf", line: 103 },
    ]);
  });

  it("attributes a /dev/null new-side header as (deleted)", () => {
    // git never emits added lines under /dev/null, but the parser is pure and
    // fed external text — pin the labeling rather than leave it dead.
    const d = ["+++ /dev/null", "@@ -1,1 +0,0 @@", '+password = "x"'].join("\n");
    const hits = scanDiffForSecrets(d);
    expect(hits[0]?.file).toBe("(deleted)");
  });

  it("strips CRLF from header and content lines", () => {
    const d = ["+++ b/main.tf\r", "@@ -0,0 +1 @@\r", '+password = "x"\r'].join("\n");
    const hits = scanDiffForSecrets(d);
    expect(hits[0]?.file).toBe("main.tf");
  });
});

describe("scanWithGitleaks subprocess contract", () => {
  it("does not spawn gitleaks at all when the input is off", () => {
    gitStub({
      diff: ["+++ b/main.tf", "@@ -0,0 +1 @@", "+  bucket = var.b"].join("\n"),
    });
    assertNoSecretsInDiff(gitCtx({}));
    expect(spawnSyncMock).not.toHaveBeenCalled();
    // the diff itself is read with logging suppressed (restricted surface)
    expect(shellMock).toHaveBeenCalledWith(
      "git",
      [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--text",
        "--no-color",
        "--unified=100000",
        "base-sha",
        "HEAD",
      ],
      {
        log: false,
        env: expect.objectContaining({ GIT_CONFIG_GLOBAL: "/dev/null" }),
      },
    );
  });

  it("finds the repository from payload.cwd, and runs from the engine's own directory with the capped buffer", () => {
    gitStub({
      diff: ["+++ b/main.tf", "@@ -0,0 +1 @@", "+  bucket = var.b"].join("\n"),
    });
    const warnSpy = vi.spyOn(log, "warning").mockImplementation(() => {});
    try {
      assertNoSecretsInDiff(gitCtx({ payload: { gitleaks: true } }));
      expect(spawnSyncMock).toHaveBeenCalledWith(
        "gitleaks",
        expect.arrayContaining(["detect"]),
        expect.objectContaining({
          cwd: expect.stringContaining("gitleaks-config-"),
          encoding: "utf-8",
          maxBuffer: 64 * 1024 * 1024,
        }),
      );
      // ENOENT (default stub) → the "not installed" degrade message
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("not installed"));

      // a real folder: git reads its configuration there before the call, and a missing one is refused
      const cwd = import.meta.dirname;
      assertNoSecretsInDiff(gitCtx({ payload: { gitleaks: true, cwd } }));
      expect(shellMock).toHaveBeenLastCalledWith(
        "git",
        expect.arrayContaining(["--absolute-git-dir"]),
        expect.objectContaining({ cwd }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("distinguishes a non-ENOENT spawn failure in the degrade message", () => {
    gitStub({
      diff: ["+++ b/main.tf", "@@ -0,0 +1 @@", "+  bucket = var.b"].join("\n"),
    });
    spawnSyncMock.mockImplementation(() => ({
      error: new Error("EACCES: permission denied"),
      status: null,
      stdout: "",
      stderr: "",
    }));
    const warnSpy = vi.spyOn(log, "warning").mockImplementation(() => {});
    try {
      assertNoSecretsInDiff(gitCtx({ payload: { gitleaks: true } }));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("could not run"));
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("not installed"));
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("parseGitleaksReport (optional gitleaks engine)", () => {
  it("maps gitleaks findings to SecretHit with a gitleaks: rule prefix", () => {
    const report = JSON.stringify([
      {
        RuleID: "aws-access-token",
        File: "main.tf",
        StartLine: 12,
        Description: "AWS",
      },
      { RuleID: "generic-api-key", File: "modules/db/main.tf", StartLine: 4 },
    ]);
    expect(parseGitleaksReport(report)).toEqual([
      { file: "main.tf", line: 12, rule: "gitleaks:aws-access-token" },
      { file: "modules/db/main.tf", line: 4, rule: "gitleaks:generic-api-key" },
    ]);
  });

  it("tolerates an empty report, empty string, and malformed JSON", () => {
    expect(parseGitleaksReport("[]")).toEqual([]);
    expect(parseGitleaksReport("")).toEqual([]);
    expect(parseGitleaksReport("not json")).toEqual([]);
    expect(parseGitleaksReport(JSON.stringify({ not: "an array" }))).toEqual([]);
  });

  it("defaults missing fields rather than throwing", () => {
    expect(parseGitleaksReport(JSON.stringify([{}]))).toEqual([
      { file: "(unknown)", line: 0, rule: "gitleaks:secret" },
    ]);
  });

  it("treats EMPTY-string fields as missing (not as a real file/rule)", () => {
    expect(parseGitleaksReport(JSON.stringify([{ File: "", RuleID: "", StartLine: 2 }]))).toEqual([
      { file: "(unknown)", line: 2, rule: "gitleaks:secret" },
    ]);
  });
});

describe("upper-bound guardrail (an Import cap such as `< 5.16.0` is kept)", () => {
  type Tree = Record<string, string>;
  const providersTf = (version: string | null, name = "aws") =>
    `terraform {\n  required_providers {\n    ${name} = {\n      source = "hashicorp/aws"\n${
      version === null ? "" : `      version = "${version}"\n`
    }    }\n  }\n}\n`;
  const useAws = 'resource "aws_s3_bucket" "b" {\n  bucket = "b"\n}\n';

  const run = (
    base: Tree,
    head: Tree,
    opts: {
      mode?: string;
      allow?: string[];
      changed?: string;
      modes?: Record<string, string>;
      hidden?: ReadonlySet<string>;
    } = {},
  ) => {
    shellMock.mockImplementation((_bin: string, args: string[]) => {
      if (args[0] === "rev-parse") return revParse(args);
      if (args[0] === "diff")
        return opts.changed ?? `${Object.keys({ ...base, ...head }).join("\n")}\n`;
      if (args[0] === "ls-tree") {
        return lsTreeAnswer(args, args.includes("basesha") ? base : head, opts.modes, opts.hidden);
      }
      const spec = args[1] ?? "";
      const ref = spec.slice(0, spec.indexOf(":"));
      const path = spec.slice(spec.indexOf(":") + 1);
      return (ref === "basesha" ? base : head)[path] ?? "";
    });
    const c = {
      toolState: {
        selectedMode: opts.mode ?? REMEDIATE_MODE,
        initialHead: { kind: "branch", name: "main" },
      },
      payload: { allowMajorUpgrade: opts.allow },
    } as unknown as ToolContext;
    return () => assertNoLoosenedUpperBound(c);
  };

  const CAP = ">= 4.0, < 5.16.0";

  it.each([
    ["relaxed to ~>", "~> 5.0"],
    ["pinned to the excluded release", "5.16.0"],
    ["raised", ">= 5.0, < 5.17.0"],
    ["replaced by a constraint that cannot be read", "whatever"],
  ])("blocks a cap %s", (_name, now) => {
    const go = run({ "versions.tf": providersTf(CAP) }, { "versions.tf": providersTf(now) });
    expect(go).toThrow(/LOOSENS 1 existing upper bound/);
    expect(go).toThrow(/provider aws \(hashicorp\/aws\): '>= 4\.0, < 5\.16\.0'/);
  });

  it("says that a constraint could not be read", () => {
    const go = run({ "versions.tf": providersTf(CAP) }, { "versions.tf": providersTf("whatever") });
    expect(go).toThrow(/could not be read, so the bound cannot be shown to be kept/);
  });

  it("blocks it in the mode whose job is to move versions, too", () => {
    const go = run(
      { "versions.tf": providersTf("< 5.16.0") },
      { "versions.tf": providersTf("5.16.0") },
      { mode: UPDATE_DEPENDENCIES_MODE },
    );
    expect(go).toThrow(/LOOSENS/);
  });

  it("is lifted for a dependency the operator names, by name, source or glob, and only for it", () => {
    const base = { "versions.tf": providersTf("< 5.16.0") };
    const head = { "versions.tf": providersTf("5.16.0") };
    for (const allow of [["aws"], ["hashicorp/aws"], ["aw*"], ["*"]]) {
      expect(run(base, head, { mode: UPDATE_DEPENDENCIES_MODE, allow })).not.toThrow();
    }
    expect(run(base, head, { mode: UPDATE_DEPENDENCIES_MODE, allow: ["azurerm"] })).toThrow(
      /LOOSENS/,
    );
  });

  it.each([
    ["the cap kept", CAP, CAP],
    ["a floor raised under it", CAP, ">= 5.0, < 5.16.0"],
    ["the cap lowered", ">= 5.0, < 5.16.0", ">= 5.0, < 5.10.0"],
    ["an exact pin bumped, no cap involved", "5.15.0", "5.16.0"],
    ["a pessimistic range bumped, no cap involved", "~> 5.0", "~> 5.2"],
  ])("lets through %s", (_name, was, now) => {
    expect(
      run({ "versions.tf": providersTf(was) }, { "versions.tf": providersTf(now) }),
    ).not.toThrow();
  });

  it("does not let the same name in another directory hide a loosened cap", () => {
    const go = run(
      { "a/versions.tf": providersTf(CAP), "b/versions.tf": providersTf("~> 5.0") },
      { "a/versions.tf": providersTf("~> 5.0"), "b/versions.tf": providersTf("~> 5.0") },
    );
    expect(go).toThrow(/a: provider aws/);
    expect(go).not.toThrow(/b: provider aws/);
  });

  describe("files git does not hand over as plain text", () => {
    it("refuses a changed versions file that is a symlink instead of reading its target's name as HCL", () => {
      // `versions.tf` now points at `real.tf`, which keeps the cap; as text it would be empty
      const go = run(
        { "versions.tf": providersTf(CAP) },
        { "versions.tf": "real.tf", "real.tf": providersTf(CAP) },
        { modes: { "versions.tf": "120000" } },
      );
      expect(go).toThrow(/versions\.tf could not be read as a Terraform/);
    });

    it("lets an untouched symlink be", () => {
      const tree = { "versions.tf": "real.tf", "real.tf": providersTf(CAP) };
      expect(
        run(tree, tree, { modes: { "versions.tf": "120000" }, changed: "real.tf\n" }),
      ).not.toThrow();
    });

    it("reads a file whose name git would quote", () => {
      const path = "módulo/versions.tf";
      expect(run({ [path]: providersTf(CAP) }, { [path]: providersTf("~> 5.0") })).toThrow(
        /LOOSENS 1 existing upper bound/,
      );
      expect(run({ [path]: providersTf(CAP) }, { [path]: providersTf(CAP) })).not.toThrow();
    });

    it("refuses a changed file that exists but is missing from its directory's listing", () => {
      const go = run(
        { "versions.tf": providersTf(CAP) },
        { "versions.tf": providersTf(CAP), "main.tf": useAws },
        { hidden: new Set(["main.tf"]), changed: "versions.tf\nmain.tf\n" },
      );
      expect(go).toThrow(/main\.tf could not be read as a Terraform/);
    });
  });

  it("reads the files of a directory the push did not touch, so a deleted entry is seen", () => {
    const go = run(
      { "versions.tf": providersTf(CAP), "main.tf": useAws },
      { "versions.tf": "", "main.tf": useAws },
      { changed: "versions.tf\n" },
    );
    expect(go).toThrow(
      /removed from required_providers while the directory still uses the provider/,
    );
  });

  // REF-67
  it("refuses a dependency update that lowers a version below the old floor", () => {
    const tf = (v: string) => ({ "versions.tf": providersTf(v) });
    const update = { mode: UPDATE_DEPENDENCIES_MODE };
    expect(run(tf("5.40.0"), tf("5.1.0"), update)).toThrow(/LOWERS/);
    expect(run(tf(">= 5.40, < 6.0"), tf("~> 5.1.0"), update)).toThrow(/LOWERS/);
    expect(run(tf("5.1.0"), tf("5.40.0"), update)).not.toThrow();
    expect(run(tf("~> 5.40"), tf("~> 5.0"), update)).not.toThrow();
    expect(run(tf(">= 5.0"), tf("~> 5.40"), update)).not.toThrow();
    // another mode may have a reason to pin an older release
    expect(run(tf("5.40.0"), tf("5.1.0"))).not.toThrow();
  });

  const mod = (name: string, version: string) =>
    `module "${name}" {\n  source  = "terraform-aws-modules/vpc/aws"\n  version = "${version}"\n}\n`;

  it.each([
    ["a renamed module", { "main.tf": mod("a", "5.40.0") }, { "main.tf": mod("b", "5.1.0") }],
    [
      "a module moved to a new directory",
      { "a/main.tf": mod("a", "5.40.0"), "a/x.tf": useAws },
      { "a/x.tf": useAws, "b/main.tf": mod("a", "5.1.0") },
    ],
    [
      "a root moved to a new directory",
      { "a/versions.tf": providersTf("5.40.0") },
      { "b/versions.tf": providersTf("5.1.0") },
    ],
  ])("refuses a downgrade behind %s", (_name, base, head) => {
    expect(run(base, head, { mode: UPDATE_DEPENDENCIES_MODE })).toThrow(/LOWERS/);
  });

  it("lets an update rename and move a module", () => {
    const go = run(
      { "a/main.tf": mod("a", "5.1.0") },
      { "b/main.tf": mod("b", "5.40.0") },
      { mode: UPDATE_DEPENDENCIES_MODE },
    );
    expect(go).not.toThrow();
  });

  it("refuses a loosened cap on a module moved out of a directory that stays", () => {
    const go = run(
      { "a/main.tf": mod("a", "< 5.0"), "a/x.tf": useAws },
      { "a/x.tf": useAws, "b/main.tf": mod("a", "~> 5.0") },
    );
    expect(go).toThrow(/LOOSENS/);
  });

  it("lets a provider nothing uses any more be removed", () => {
    expect(run({ "versions.tf": providersTf(CAP) }, { "versions.tf": "" })).not.toThrow();
  });

  it("lets a whole root move with its cap, and refuses the move that loosens it", () => {
    const old = { "old/versions.tf": providersTf(CAP), "old/main.tf": useAws };
    expect(run(old, { "new/versions.tf": providersTf(CAP), "new/main.tf": useAws })).not.toThrow();
    expect(run(old, { "new/versions.tf": providersTf("~> 5.0"), "new/main.tf": useAws })).toThrow(
      /LOOSENS/,
    );
  });

  it("reads a JSON configuration, and refuses one it cannot read", () => {
    const json = (version: string) =>
      JSON.stringify({
        terraform: { required_providers: { aws: { source: "hashicorp/aws", version } } },
      });
    expect(run({ "versions.tf.json": json(CAP) }, { "versions.tf.json": json("~> 5.0") })).toThrow(
      /LOOSENS/,
    );
    expect(run({ "versions.tf.json": json(CAP) }, { "versions.tf.json": "{ oops" })).toThrow(
      /could not be read as a Terraform configuration/,
    );
  });

  it("does nothing outside a guarded mode, or when no Terraform file changed", () => {
    const base = { "versions.tf": providersTf(CAP) };
    const head = { "versions.tf": providersTf("~> 5.0") };
    expect(run(base, head, { mode: "Build" })).not.toThrow();
    expect(run(base, head, { changed: "README.md\n" })).not.toThrow();
  });
});

describe("major-bump guardrail (G8 — a version constraint may not cross a major alone)", () => {
  // The guard derives everything from git rather than from a recorded tool
  // result, so the mock stands in for the three reads it makes: the run-start
  // sha, the changed-file list, and each file's content at both refs.
  const versionsTf = (constraint: string | null) => `terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
${constraint === null ? "" : `      version = "${constraint}"\n`}    }
  }
}`;

  const ctx = (
    selectedMode: string | undefined,
    before: string | null,
    after: string | null,
    allowMajorUpgrade?: string[],
    changedFile = "versions.tf",
  ) => {
    shellMock.mockImplementation((_bin: string, args: string[]) => {
      if (args[0] === "rev-parse") return "basesha";
      if (args[0] === "diff") return changedFile;
      if (args[0] === "show") {
        return args[1]?.startsWith("basesha:") ? versionsTf(before) : versionsTf(after);
      }
      return "";
    });
    return {
      toolState: { selectedMode, initialHead: { kind: "branch", name: "main" } },
      payload: { allowMajorUpgrade },
    } as unknown as ToolContext;
  };

  it("blocks a bump that crosses a major", () => {
    expect(() => assertNoUnreviewedMajorBump(ctx(REMEDIATE_MODE, "~> 5.0", "~> 6.0"))).toThrow(
      /ACROSS A MAJOR/,
    );
  });

  it("sees a `.tofu` file, so the guard cannot be sidestepped by dialect", () => {
    // `required_providers` is valid in a `.tofu`, and on a shadow-file repo that
    // is the file OpenTofu actually loads. Once `DEFAULT_ALLOWED_PATHS` admitted
    // `.tofu` this guard filtered to `.tf` alone, so the same floated constraint
    // written one extension over returned early and was never checked.
    expect(() =>
      assertNoUnreviewedMajorBump(ctx(REMEDIATE_MODE, "~> 5.0", "~> 6.0", undefined, "main.tofu")),
    ).toThrow(/ACROSS A MAJOR/);
    expect(() =>
      assertNoUnreviewedMajorBump(ctx(REMEDIATE_MODE, "~> 5.0", ">= 5.0", ["*"], "main.tofu")),
    ).toThrow(/MORE THAN ONE MAJOR/);
  });

  describe("a `.tf.json` file is read like HCL, and one that cannot be read blocks", () => {
    const json = (constraint: string) =>
      JSON.stringify({
        terraform: {
          required_providers: { aws: { source: "hashicorp/aws", version: constraint } },
        },
      });
    const withJson = (before: string, after: string) => {
      shellMock.mockImplementation((_bin: string, args: string[]) => {
        if (args[0] === "rev-parse") return "basesha";
        if (args[0] === "diff") return "cdk.tf.json";
        if (args[0] === "show") return args[1]?.startsWith("basesha:") ? before : after;
        return "";
      });
      return {
        toolState: { selectedMode: REMEDIATE_MODE, initialHead: { kind: "branch", name: "main" } },
        payload: {},
      } as unknown as ToolContext;
    };

    it("blocks a bump that crosses a major", () => {
      expect(() => assertNoUnreviewedMajorBump(withJson(json("~> 5.0"), json("~> 6.0")))).toThrow(
        /ACROSS A MAJOR/,
      );
    });

    it("lets an unchanged constraint through", () => {
      expect(() =>
        assertNoUnreviewedMajorBump(withJson(json("~> 5.0"), json("~> 5.0"))),
      ).not.toThrow();
    });

    it("blocks when the changed file is not JSON it can read", () => {
      expect(() => assertNoUnreviewedMajorBump(withJson(json("~> 5.0"), "{ oops"))).toThrow(
        /cdk\.tf\.json.*could not be read/,
      );
    });
  });

  it("still ignores a `.tfvars` change — values, never version constraints", () => {
    expect(() =>
      assertNoUnreviewedMajorBump(
        ctx(REMEDIATE_MODE, "~> 5.0", "~> 6.0", undefined, "prod.tfvars"),
      ),
    ).not.toThrow();
  });

  it("allows a crossing the operator opted into (name, glob, or *)", () => {
    for (const allow of [["aws"], ["aw*"], ["*"]]) {
      expect(() =>
        assertNoUnreviewedMajorBump(ctx(REMEDIATE_MODE, "~> 5.0", "~> 6.0", allow)),
      ).not.toThrow();
    }
  });

  it("also matches what a dependency IS — its source — not only this repo's name for it", () => {
    expect(() =>
      assertNoUnreviewedMajorBump(ctx(REMEDIATE_MODE, "~> 5.0", "~> 6.0", ["hashicorp/aws"])),
    ).not.toThrow();

    const moduleTf = (version: string) =>
      `module "uploads" {\n  source  = "terraform-aws-modules/s3-bucket/aws"\n  version = "${version}"\n}\n`;
    const moduleCtx = (allow: string[] | undefined) => {
      shellMock.mockImplementation((_bin: string, args: string[]) => {
        if (args[0] === "rev-parse") return "basesha";
        if (args[0] === "diff") return "main.tf";
        if (args[0] === "show")
          return moduleTf(args[1]?.startsWith("basesha:") ? "3.15.1" : "4.11.0");
        return "";
      });
      return {
        toolState: {
          selectedMode: UPDATE_DEPENDENCIES_MODE,
          initialHead: { kind: "branch", name: "main" },
        },
        payload: { allowMajorUpgrade: allow },
      } as unknown as ToolContext;
    };
    expect(() => assertNoUnreviewedMajorBump(moduleCtx(undefined))).toThrow(
      /module uploads \(terraform-aws-modules\/s3-bucket\/aws\): '3\.15\.1' → '4\.11\.0'/,
    );
    for (const allow of [
      ["uploads"],
      ["terraform-aws-modules/s3-bucket/aws"],
      ["terraform-aws-modules/**"],
    ]) {
      expect(() => assertNoUnreviewedMajorBump(moduleCtx(allow))).not.toThrow();
    }
  });

  it("blocks a constraint widened to FLOAT across majors, and allow_major_upgrade does not unlock it", () => {
    // the asymmetry is the point: a major bump is legitimate work needing a
    // human, but a floating constraint is something the product promises never
    // to ship, so there is no opt-in for it.
    expect(() => assertNoUnreviewedMajorBump(ctx(REMEDIATE_MODE, "~> 5.0", ">= 5.0"))).toThrow(
      /MORE THAN ONE MAJOR/,
    );
    expect(() =>
      assertNoUnreviewedMajorBump(ctx(REMEDIATE_MODE, "~> 5.0", ">= 5.0", ["*"])),
    ).toThrow(/MORE THAN ONE MAJOR/);
  });

  it("blocks a constraint that was removed outright", () => {
    expect(() => assertNoUnreviewedMajorBump(ctx(REMEDIATE_MODE, "~> 5.0", null))).toThrow(
      /MORE THAN ONE MAJOR/,
    );
  });

  it("allows a minor bump", () => {
    expect(() =>
      assertNoUnreviewedMajorBump(ctx(REMEDIATE_MODE, "~> 5.0", "~> 5.2")),
    ).not.toThrow();
  });

  it("engages for the dependency verb, which is where major bumps actually happen", () => {
    expect(() =>
      assertNoUnreviewedMajorBump(ctx(UPDATE_DEPENDENCIES_MODE, "~> 5.0", "~> 6.0")),
    ).toThrow(/ACROSS A MAJOR/);
  });

  it("is a no-op outside guarded modes", () => {
    expect(() => assertNoUnreviewedMajorBump(ctx("Build", "~> 5.0", "~> 6.0"))).not.toThrow();
    expect(() => assertNoUnreviewedMajorBump(ctx(undefined, "~> 5.0", "~> 6.0"))).not.toThrow();
  });

  // REF-67: each directory is its own root with its own constraints; the same name elsewhere
  // must not stand in for it
  it.each([
    ["provider floated", "~> 5.0", ">= 4.0", /MORE THAN ONE MAJOR/],
    ["provider moved across a major", "~> 5.0", "~> 6.0", /ACROSS A MAJOR/],
  ])("judges every changed directory: %s in the second one", (_name, before, after, refusal) => {
    shellMock.mockImplementation((_bin: string, args: string[]) => {
      if (args[0] === "rev-parse") return "basesha";
      if (args[0] === "diff") return "a/versions.tf\nb/versions.tf";
      if (args[0] === "show") {
        const bumped = !args[1]?.startsWith("basesha:") && args[1]?.includes("b/versions.tf");
        return versionsTf(bumped ? after : before);
      }
      return "";
    });
    const c = {
      toolState: { selectedMode: REMEDIATE_MODE, initialHead: { kind: "branch", name: "main" } },
      payload: {},
    } as unknown as ToolContext;
    expect(() => assertNoUnreviewedMajorBump(c)).toThrow(refusal);
  });

  it.each([
    ["a root moved as it was", "~> 5.0", false],
    ["a root moved across a major", "~> 6.0", true],
  ])("follows a moved root: %s", (_name, after, refused) => {
    shellMock.mockImplementation((_bin: string, args: string[]) => {
      if (args[0] === "rev-parse") return "basesha";
      if (args[0] === "diff") return "new/versions.tf\nold/versions.tf";
      if (args[0] === "show") {
        const [ref, path] = (args[1] ?? "").split(":");
        if (ref === "basesha") return path?.includes("old/") ? versionsTf("~> 5.0") : "";
        return path?.includes("new/") ? versionsTf(after) : "";
      }
      return "";
    });
    const c = {
      toolState: { selectedMode: REMEDIATE_MODE, initialHead: { kind: "branch", name: "main" } },
      payload: {},
    } as unknown as ToolContext;
    const go = expect(() => assertNoUnreviewedMajorBump(c));
    if (refused) go.toThrow(/ACROSS A MAJOR/);
    else go.not.toThrow();
  });

  it("is a no-op when no .tf file changed", () => {
    shellMock.mockImplementation((_bin: string, args: string[]) =>
      args[0] === "rev-parse" ? "basesha" : args[0] === "diff" ? "README.md" : "",
    );
    const c = {
      toolState: { selectedMode: REMEDIATE_MODE, initialHead: { kind: "branch", name: "main" } },
      payload: {},
    } as unknown as ToolContext;
    expect(() => assertNoUnreviewedMajorBump(c)).not.toThrow();
  });
});

describe("withChangedFilesMemo — one git diff for a whole gate sequence", () => {
  // Counted at the SHELL boundary, because the saving is spawns, not calls: a
  // memo that returned the right answer while still shelling out would satisfy
  // every other assertion in this file and save nothing.
  const gitDiffs = () =>
    shellMock.mock.calls.filter(
      (call) => call[0] === "git" && Array.isArray(call[1]) && call[1][0] === "diff",
    ).length;

  const ctx = () =>
    ({
      toolState: {
        selectedMode: REMEDIATE_MODE,
        initialHead: { kind: "branch", name: "main" },
      },
      payload: {},
    }) as unknown as ToolContext;

  beforeEach(() => {
    shellMock.mockReset();
    shellMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "git" && args[0] === "rev-parse") return "basesha";
      if (cmd === "git" && args[0] === "diff") return "main.tf\nvariables.tf";
      return "";
    });
  });

  it("asks git once however many gates read the list", () => {
    const c = ctx();
    withChangedFilesMemo(c, () => {
      for (let i = 0; i < 5; i++) changedFilesSinceRunStart(c);
    });
    expect(gitDiffs()).toBe(1);
  });

  it("still returns the real list, not an empty one", () => {
    const c = ctx();
    withChangedFilesMemo(c, () => {
      expect(changedFilesSinceRunStart(c)).toEqual(["main.tf", "variables.tf"]);
      expect(changedFilesSinceRunStart(c)).toEqual(["main.tf", "variables.tf"]);
    });
  });

  it("does not leak across scopes — a later push sees its own diff", () => {
    // The whole reason this is scoped rather than cached on the run: a memo that
    // outlived the push would answer the next one from before its commits.
    const c = ctx();
    withChangedFilesMemo(c, () => changedFilesSinceRunStart(c));
    shellMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "git" && args[0] === "rev-parse") return "basesha";
      if (cmd === "git" && args[0] === "diff") return "second-push.tf";
      return "";
    });
    withChangedFilesMemo(c, () => {
      expect(changedFilesSinceRunStart(c)).toEqual(["second-push.tf"]);
    });
    expect(gitDiffs()).toBe(2);
  });

  it("computes nothing when no gate asks", () => {
    // Lazy on purpose: precomputing would make every mode pay a git diff, and
    // would let a git failure refuse a push whose gates never needed one.
    withChangedFilesMemo(ctx(), () => {
      /* a mode whose gates are all no-ops */
    });
    expect(gitDiffs()).toBe(0);
  });

  it("outside a scope, every call still asks git", () => {
    const c = ctx();
    changedFilesSinceRunStart(c);
    changedFilesSinceRunStart(c);
    expect(gitDiffs()).toBe(2);
  });

  it("the scope is CLOSED on exit, not merely replaced on the next entry", () => {
    // The leak this catches is quiet: if the scope is never torn down, a caller
    // that reads the list outside any push — with no `withChangedFilesMemo` to
    // reset it — keeps getting the answer from the last push, indefinitely.
    // Entering a new scope would paper over it, so the check has to be a bare
    // call after the scope has ended.
    const c = ctx();
    withChangedFilesMemo(c, () => changedFilesSinceRunStart(c));
    expect(c.toolState.changedFilesMemo).toBeUndefined();

    shellMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "git" && args[0] === "rev-parse") return "basesha";
      if (cmd === "git" && args[0] === "diff") return "after-the-push.tf";
      return "";
    });
    expect(changedFilesSinceRunStart(c)).toEqual(["after-the-push.tf"]);
  });

  it("never caches a failed diff — the next gate retries and still fails closed", () => {
    // The fail-closed contract: a git error must propagate from whichever gate
    // asked, never be absorbed into a memo as "nothing changed".
    const c = ctx();
    shellMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "git" && args[0] === "rev-parse") return "basesha";
      throw new Error("fatal: bad revision");
    });
    withChangedFilesMemo(c, () => {
      expect(() => changedFilesSinceRunStart(c)).toThrow(/bad revision/);
      expect(() => changedFilesSinceRunStart(c)).toThrow(/bad revision/);
    });
  });

  it("restores the outer scope when nested", () => {
    const c = ctx();
    withChangedFilesMemo(c, () => {
      changedFilesSinceRunStart(c);
      withChangedFilesMemo(c, () => {
        changedFilesSinceRunStart(c);
      });
      // back in the outer scope: still memoised, no third diff
      changedFilesSinceRunStart(c);
    });
    expect(gitDiffs()).toBe(2);
  });
});

describe("runStartSha (the baseline every push-time gate diffs against)", () => {
  const ctx = (toolState: Record<string, unknown>) =>
    ({ toolState, payload: {} }) as unknown as ToolContext;

  // Braces: a function returned from beforeEach is run by vitest as a teardown hook.
  beforeEach(() => {
    shellMock.mockReset();
  });

  it("resolves the commit recorded at set-up, not the branch name the agent can move", () => {
    shellMock.mockImplementation((_bin: string, args: string[]) => args[1] ?? "");
    const sha = runStartSha(
      ctx({ initialHead: { kind: "branch", name: "main" }, initialSha: "startsha" }),
    );
    expect(sha).toBe("startsha");
  });

  it("falls back to the branch name when no commit was recorded", () => {
    shellMock.mockImplementation((_bin: string, args: string[]) => args[1] ?? "");
    expect(runStartSha(ctx({ initialHead: { kind: "branch", name: "main" } }))).toBe("main");
  });
});

describe("a pinned mode binds the guardrails without a select_mode call", () => {
  // the workflow pins the mode in the payload; the agent is only ASKED to call
  // select_mode first, so the gates must not wait for it
  const pinned = (mode: string, payload: Record<string, unknown> = {}) =>
    ({
      toolState: { initialHead: { kind: "branch", name: "main" } },
      payload: { mode, ...payload },
      tmpdir: "",
    }) as unknown as ToolContext;

  it("applies the Terraform-only path allow-list to a pinned Remediate run", () => {
    gitStub({ diffNames: ".github/workflows/x.yml\n" });
    expect(() => enforceRemediationPaths(pinned(REMEDIATE_MODE))).toThrow(
      /push blocked.*\.github\/workflows\/x\.yml/s,
    );
  });

  it("applies the PR caps to a pinned run", () => {
    const ctx = pinned(REFACTOR_MODE, { maxPrs: 1 });
    ctx.toolState.remediationPrsOpened = 1;
    expect(() => assertUnderPrCap(ctx)).toThrow(/PR limit reached/);
    recordRemediationPrOpened(ctx);
    expect(ctx.toolState.remediationPrsOpened).toBe(2);
  });

  it("keeps a pinned read-only mode unguarded", () => {
    gitStub({ diffNames: "README.md\n" });
    expect(() => enforceRemediationPaths(pinned("Assess"))).not.toThrow();
  });

  it("adds the cost artifact path for a pinned CostOptimization run", () => {
    expect(resolveAllowedPaths(pinned(COST_OPTIMIZATION_MODE))).toContain(COST_FILE);
    expect(resolveAllowedPaths(pinned(REMEDIATE_MODE))).toEqual([...DEFAULT_ALLOWED_PATHS]);
  });

  it("lets UpdateDependencies, and only it, change the provider lock file", () => {
    const lock = "main.tf\nenvs/prod/.terraform.lock.hcl\n";
    gitStub({ diffNames: lock });
    expect(() => enforceRemediationPaths(pinned(UPDATE_DEPENDENCIES_MODE))).not.toThrow();
    expect(resolveAllowedPaths(pinned(REMEDIATE_MODE))).not.toContain("**/.terraform.lock.hcl");
    gitStub({ diffNames: lock });
    expect(() => enforceRemediationPaths(pinned(REMEDIATE_MODE))).toThrow(/terraform.lock.hcl/);
    gitStub({ diffNames: "README.md\n" });
    expect(() => enforceRemediationPaths(pinned(UPDATE_DEPENDENCIES_MODE))).toThrow(/README.md/);
  });

  it("lets the selected mode win over the pin (they are the same by construction)", () => {
    const ctx = pinned(REMEDIATE_MODE);
    ctx.toolState.selectedMode = "Assess";
    gitStub({ diffNames: "README.md\n" });
    expect(() => enforceRemediationPaths(ctx)).not.toThrow();
  });
});

describe("isEngineBranch (the branches a guarded mode may write to)", () => {
  it("accepts the namespaces the engine opens its PRs from", () => {
    for (const name of [
      "remediate/s3-encryption",
      "remediate/batch-abc123--develop",
      "remediate-refactor/g1",
      "arkwarden/refactor-logging",
      "arkwarden/generate-vpc",
    ]) {
      expect(isEngineBranch(name), name).toBe(true);
    }
  });

  it("rejects a person's branch and near-miss names", () => {
    for (const name of [
      "main",
      "release/1.x",
      "feature/remediate/x",
      "remediate",
      "arkwardenx/y",
      "Remediate/x",
    ]) {
      expect(isEngineBranch(name), name).toBe(false);
    }
  });
});

describe("remediation verification guardrail (a fix ships only on a clean ✗→✓ re-scan of its tree)", () => {
  const verified = {
    tree_fingerprint: CURRENT_TREE,
    known_ids: ["c1", "c2"],
    resolved: ["c1", "c2"],
    remaining: [] as string[],
    unverifiable: [] as string[],
    unproven: [] as string[],
    regressions: [] as string[],
  };
  const ctx = (
    selectedMode: string | undefined,
    scanSession: Partial<ScanSession> = {},
    changed = "main.tf\n",
    branch = "remediate/g1",
  ) => {
    shellMock.mockImplementation((_bin: string, args: string[]) =>
      args[0] === "rev-parse" ? (args.includes("--abbrev-ref") ? branch : "basesha") : changed,
    );
    return {
      toolState: {
        selectedMode,
        initialHead: { kind: "branch", name: "main" },
        // the group the run's scan reported, which the branch being shipped names
        scanSession: {
          remediationGroups: [{ id: "g1", branch: "remediate/g1", concern_ids: ["c1", "c2"] }],
          ...scanSession,
        },
      },
      payload: {},
    } as unknown as ToolContext;
  };

  describe("a run dispatched for named concerns", () => {
    // c1 was asked for (its group is g1); c3 and c4 sit elsewhere and no group carries them
    const concern = (id: string, file: string) =>
      [id, { id, location: { file, line: 1 } }] as const;
    const dispatched = (changed: string, firing: string[] = []) => {
      const c = ctx(
        REMEDIATE_MODE,
        {
          remediationGroups: [{ id: "g1", branch: "remediate/g1", concern_ids: ["c1"] }],
          concernsById: new Map([
            concern("c1", "sg.tf"),
            concern("c2", "sg.tf"),
            concern("c3", "sg.tf"),
            concern("c4", "db.tf"),
          ]) as unknown as NonNullable<ScanSession["concernsById"]>,
          siteById: new Map([
            ["c1", "aws_security_group.ssh"],
            ["c2", "aws_security_group.ssh"],
            ["c3", "aws_security_group.web"],
            ["c4", "aws_db_instance.main"],
          ]),
          remediationVerification: {
            ...verified,
            known_ids: ["c1", "c3", "c4"],
            firing_ids: firing,
          },
        },
        changed,
      );
      c.payload = { concernIds: ["c1"] } as unknown as ToolContext["payload"];
      return c;
    };

    it("refuses a change that also fixes a concern in another file, even one it verified", () => {
      expect(() => assertRemediationVerified(dispatched("sg.tf\ndb.tf\n", ["c3"]))).toThrow(
        /did not ask for \(c4\)/,
      );
    });

    it("refuses a change that also fixes another resource of the same file", () => {
      expect(() => assertRemediationVerified(dispatched("sg.tf\n"))).toThrow(
        /did not ask for \(c3\)/,
      );
    });

    it("allows what clears with the requested concern on its resource, and what still fires", () => {
      // c2 is the same resource as c1 (another scanner's report of it); c3 still fires
      expect(() => assertRemediationVerified(dispatched("sg.tf\n", ["c3"]))).not.toThrow();
    });
  });

  it("refuses to ship Terraform changes when the re-scan never ran", () => {
    expect(() => assertRemediationVerified(ctx(REMEDIATE_MODE))).toThrow(
      /never ran terraform_verify_remediation/,
    );
  });

  it.each([
    ["regressions", { regressions: ["CKV_9:main.tf"] }, "the fix introduced 1 new finding(s)"],
    ["remaining", { remaining: ["CKV_9:main.tf"] }, "the re-scan did not clear 1 finding(s)"],
    ["uncovered", { known_ids: ["c1"] }, "the re-scan did not cover 1 of the group's 2 finding(s)"],
  ])("gives the log a reason with counts and no finding id (%s)", (_name, over, reason) => {
    let error: unknown;
    try {
      assertRemediationVerified(
        ctx(REMEDIATE_MODE, { remediationVerification: { ...verified, ...over } }),
      );
    } catch (e) {
      error = e;
    }
    expect(logReasonOf(error)).toBe(`blocked by the remediation verification guardrail: ${reason}`);
  });

  it("allows a push whose tree the re-scan cleared", () => {
    expect(() =>
      assertRemediationVerified(ctx(REMEDIATE_MODE, { remediationVerification: verified })),
    ).not.toThrow();
  });

  it("refuses once the tree (or a lock file) changed after the re-scan", () => {
    expect(() =>
      assertRemediationVerified(
        ctx(REMEDIATE_MODE, {
          remediationVerification: { ...verified, tree_fingerprint: "earlier-tree" },
        }),
      ),
    ).toThrow(/changed since terraform_verify_remediation last ran/);
    expect(() =>
      assertRemediationVerified(
        ctx(REMEDIATE_MODE, {
          remediationVerification: { ...verified, tree_fingerprint: undefined },
        }),
      ),
    ).toThrow(/changed since terraform_verify_remediation last ran/);
  });

  it("refuses a re-scan of ids no scan of the run reported, so a made-up id proves nothing", () => {
    expect(() =>
      assertRemediationVerified(
        ctx(REMEDIATE_MODE, { remediationVerification: { ...verified, known_ids: [] } }),
      ),
    ).toThrow(/did not cover 2 of the 2 concern\(s\)/);
  });

  it("refuses a re-scan that covers only part of the group being shipped", () => {
    expect(() =>
      assertRemediationVerified(
        ctx(REMEDIATE_MODE, {
          remediationVerification: { ...verified, known_ids: ["c1", "an-unrelated-id"] },
        }),
      ),
    ).toThrow(/did not cover 1 of the 2 concern\(s\) of this group \(c2\)/);
  });

  it("refuses a branch that names no group the run's scans reported", () => {
    expect(() =>
      assertRemediationVerified(
        ctx(
          REMEDIATE_MODE,
          { remediationVerification: verified },
          "main.tf\n",
          "remediate/some-other-group",
        ),
      ),
    ).toThrow(/not the branch of any remediation group/);
    expect(() =>
      assertRemediationVerified(
        ctx(REMEDIATE_MODE, { remediationVerification: verified, remediationGroups: [] }),
      ),
    ).toThrow(/not the branch of any remediation group/);
  });

  it("ties the group to the branch the push writes to, not the checked-out branch's name", () => {
    // HEAD is the verified group's own branch, but the push lands on another remote branch
    const c = ctx(REMEDIATE_MODE, { remediationVerification: verified });
    expect(() => assertRemediationVerified(c, () => "remediate/g1")).not.toThrow();
    expect(() => assertRemediationVerified(c, () => "remediate/other")).toThrow(
      /not the branch of any remediation group/,
    );
    expect(() => assertRemediationVerified(c, () => "main")).toThrow(
      /not the branch of any remediation group/,
    );
  });

  it("takes no lenient group id out of the branch name", () => {
    for (const branch of ["remediate/g1--evil", "remediate/g1-extra", "remediate-refactor/g1"]) {
      expect(
        () =>
          assertRemediationVerified(
            ctx(REMEDIATE_MODE, { remediationVerification: verified }, "main.tf\n", branch),
          ),
        branch,
      ).toThrow(/not the branch of any remediation group/);
    }
  });

  it("accepts the combined verb's namespace only for the combined verb, built from the recorded group", () => {
    const withBase = {
      remediationGroups: [{ id: "g1", branch: "remediate/g1--develop", concern_ids: ["c1", "c2"] }],
      remediationVerification: verified,
    };
    const combined = (branch: string) =>
      ctx(
        REMEDIATE_AND_REFACTOR_MODE,
        { scanReportedConcerns: true, ...withBase },
        "main.tf\n",
        branch,
      );
    for (const ok of [
      "remediate/g1--develop",
      "remediate-refactor/g1",
      "remediate-refactor/g1--develop",
    ])
      expect(() => assertRemediationVerified(combined(ok)), ok).not.toThrow();
    expect(() => assertRemediationVerified(combined("remediate-refactor/g2"))).toThrow(
      /not the branch of any remediation group/,
    );
    expect(() =>
      assertRemediationVerified(
        ctx(REMEDIATE_MODE, withBase, "main.tf\n", "remediate-refactor/g1"),
      ),
    ).toThrow(/not the branch of any remediation group/);
  });

  it("refuses a branch that changes a file holding a concern the re-scan did not cover", () => {
    const other = (file: string) =>
      ({ id: "c3", location: { file, line: 3 } }) as unknown as Concern;
    const session = (file: string) => ({
      // c3 belongs to another group of the run, whose file this branch also carries
      remediationGroups: [
        { id: "g1", branch: "remediate/g1", concern_ids: ["c1", "c2"] },
        { id: "g2", branch: "remediate/g2", concern_ids: ["c3"] },
      ],
      concernsById: new Map([["c3", other(file)]]),
      remediationVerification: verified,
    });
    expect(() =>
      assertRemediationVerified(ctx(REMEDIATE_MODE, session("main.tf"), "main.tf\nvars.tf\n")),
    ).toThrow(/changes file\(s\) holding 1 concern\(s\) .*\(c3\)/);
    // a different spelling of the same path is the same file
    expect(() =>
      assertRemediationVerified(ctx(REMEDIATE_MODE, session("./vars.tf"), "main.tf\nvars.tf\n")),
    ).toThrow(/\(c3\)/);
    // the concern's file is not in the diff, or the re-scan covered it
    expect(() =>
      assertRemediationVerified(ctx(REMEDIATE_MODE, session("other.tf"), "main.tf\n")),
    ).not.toThrow();
    expect(() =>
      assertRemediationVerified(
        ctx(REMEDIATE_MODE, {
          ...session("main.tf"),
          remediationVerification: { ...verified, known_ids: ["c1", "c2", "c3"] },
        }),
      ),
    ).not.toThrow();
  });

  it("lets a branch change a file whose other concern the re-scan saw still firing (a variable added, one rule fixed across files)", () => {
    // the fix for g1 adds a variable to vars.tf, which holds an unrelated finding (g2's c3):
    // c3 is still there after the change, so nothing in this diff fixes it unverified
    const held = { id: "c3", location: { file: "vars.tf", line: 3 } } as unknown as Concern;
    const session = (firing: string[] | undefined) => ({
      remediationGroups: [
        { id: "g1", branch: "remediate/g1", concern_ids: ["c1", "c2"] },
        { id: "g2", branch: "remediate/g2", concern_ids: ["c3"] },
      ],
      concernsById: new Map([["c3", held]]),
      remediationVerification: { ...verified, firing_ids: firing },
    });
    expect(() =>
      assertRemediationVerified(ctx(REMEDIATE_MODE, session(["c3"]), "main.tf\nvars.tf\n")),
    ).not.toThrow();
    // gone from the re-scan (fixed in passing, or its scanner did not look): not seen firing
    for (const unseen of [[], undefined])
      expect(() =>
        assertRemediationVerified(ctx(REMEDIATE_MODE, session(unseen), "main.tf\nvars.tf\n")),
      ).toThrow(/\(c3\)/);
  });

  it("ignores a concern no group carries (below the threshold, suppressed) in a changed file", () => {
    const stray = { id: "c9", location: { file: "main.tf", line: 1 } } as unknown as Concern;
    expect(() =>
      assertRemediationVerified(
        ctx(REMEDIATE_MODE, {
          concernsById: new Map([["c9", stray]]),
          remediationVerification: verified,
        }),
      ),
    ).not.toThrow();
  });

  it("refuses a re-scan whose tree could not be fingerprinted in full", () => {
    const sentinel = "unfingerprintable:file-cap:x";
    expect(isUnfingerprintable(sentinel)).toBe(true);
    // recorded as unfingerprintable — even against an identical sentinel on disk
    vi.mocked(proofTreeFingerprint).mockReturnValueOnce(sentinel);
    expect(() =>
      assertRemediationVerified(
        ctx(REMEDIATE_MODE, {
          remediationVerification: { ...verified, tree_fingerprint: sentinel },
        }),
      ),
    ).toThrow(/changed since terraform_verify_remediation last ran/);
    // the tree on disk is unfingerprintable now
    vi.mocked(proofTreeFingerprint).mockReturnValueOnce(sentinel);
    expect(() =>
      assertRemediationVerified(ctx(REMEDIATE_MODE, { remediationVerification: verified })),
    ).toThrow(/changed since terraform_verify_remediation last ran/);
  });

  it("ties a combined run's remediate-refactor branch, and a batch branch, to their groups", () => {
    expect(() =>
      assertRemediationVerified(
        ctx(
          REMEDIATE_AND_REFACTOR_MODE,
          { scanReportedConcerns: true, remediationVerification: verified },
          "main.tf\n",
          "remediate-refactor/g1",
        ),
      ),
    ).not.toThrow();
    const batch = { id: "batch-1", branch: "remediate/batch-1", concern_ids: ["c1", "c2", "c3"] };
    expect(() =>
      assertRemediationVerified(
        ctx(
          REMEDIATE_MODE,
          { remediationGroups: [batch], remediationVerification: verified },
          "main.tf\n",
          "remediate/batch-1",
        ),
      ),
    ).toThrow(/did not cover 1 of the 3 concern\(s\) of this group \(c3\)/);
  });

  it("refuses while a concern remains, a scanner did not look, or the fix introduced one", () => {
    for (const bad of [
      { remaining: ["c1"] },
      { unverifiable: ["c1"] },
      { regressions: ["new1"] },
      { suppressions_unchecked: true },
    ]) {
      expect(() =>
        assertRemediationVerified(
          ctx(REMEDIATE_MODE, { remediationVerification: { ...verified, ...bad } }),
        ),
      ).toThrow(/remediation verification guardrail/);
    }
  });

  it("does not block on a cloud finding only the plan proves", () => {
    expect(() =>
      assertRemediationVerified(
        ctx(REMEDIATE_MODE, { remediationVerification: { ...verified, unproven: ["c1"] } }),
      ),
    ).not.toThrow();
  });

  it("covers RefreshRemediation and the combined verb, and no other mode", () => {
    expect(() => assertRemediationVerified(ctx(REFRESH_REMEDIATION_MODE))).toThrow(
      /remediation verification guardrail/,
    );
    expect(() =>
      assertRemediationVerified(ctx(REMEDIATE_AND_REFACTOR_MODE, { scanReportedConcerns: true })),
    ).toThrow(/remediation verification guardrail/);
    expect(() => assertRemediationVerified(ctx(REFACTOR_MODE))).not.toThrow();
    expect(() => assertRemediationVerified(ctx("Build"))).not.toThrow();
    expect(() => assertRemediationVerified(ctx(undefined))).not.toThrow();
  });

  it("lets a combined run ship a pure refactor only when a full terraform_scan RAN and never reported a concern", () => {
    expect(() =>
      assertRemediationVerified(ctx(REMEDIATE_AND_REFACTOR_MODE, { fullScanRan: true })),
    ).not.toThrow();
  });

  it("does not exempt a combined run on a baseline a narrow or agent-supplied source set", () => {
    // read_findings / a diff-scoped scan set a baseline without a full-workspace scan having run
    expect(() =>
      assertRemediationVerified(ctx(REMEDIATE_AND_REFACTOR_MODE, { baselineConcernKeys: [] })),
    ).toThrow(/never ran terraform_verify_remediation/);
    expect(() =>
      assertRemediationVerified(
        ctx(REMEDIATE_AND_REFACTOR_MODE, { baselineConcernIds: [], lastScanConcerns: [] }),
      ),
    ).toThrow(/never ran terraform_verify_remediation/);
  });

  it("fails closed for a combined run that never scanned", () => {
    expect(() => assertRemediationVerified(ctx(REMEDIATE_AND_REFACTOR_MODE))).toThrow(
      /never ran terraform_verify_remediation/,
    );
  });

  it("does not let a clean re-scan after concerns were reported exempt a combined run", () => {
    // the re-scan after the fix replaces the baseline with an empty one
    expect(() =>
      assertRemediationVerified(
        ctx(REMEDIATE_AND_REFACTOR_MODE, { fullScanRan: true, scanReportedConcerns: true }),
      ),
    ).toThrow(/never ran terraform_verify_remediation/);
  });

  it("is triggered by any changed file, not only Terraform sources", () => {
    for (const changed of ["README.md\n", ".terraform.lock.hcl\n", "main.tf.json\n"]) {
      expect(() => assertRemediationVerified(ctx(REMEDIATE_MODE, {}, changed))).toThrow(
        /remediation verification guardrail/,
      );
    }
  });

  it("lets a run that changed nothing ship", () => {
    expect(() => assertRemediationVerified(ctx(REMEDIATE_MODE, {}, ""))).not.toThrow();
  });
});
