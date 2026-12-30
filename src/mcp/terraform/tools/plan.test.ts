/**
 * `terraform/tools/plan.ts` — cloud-credential collection for the plan tool.
 * Migrated verbatim from the `mcp/terraform.test.ts` monolith (E12).
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalToolContext } from "#app/mcp/localContext";
import { buildPlanBundle, serializePlanBundle } from "#app/mcp/terraform/planBundle";
import { collectCloudCredentials, runPlan, runPlanForRun } from "#app/mcp/terraform/tools/plan";
import { isUnfingerprintable, planTreeFingerprint } from "#app/mcp/terraform/treeFingerprint";
import { applyLocalTreeTrust, markTreeUntrusted, resetTreeTrust } from "#app/scan/index";

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

describe("runPlan on an untrusted tree", () => {
  afterEach(() => resetTreeTrust());

  const ctx = { payload: { cwd: "." }, toolState: {}, tmpdir: "." } as unknown as LocalToolContext;

  it("never plans: not with credentials in hand, and it says why instead of 'no credentials'", async () => {
    markTreeUntrusted("pull request #7 comes from a fork");
    const planOneRoot = vi.fn();
    const result = await runPlan(ctx, { planOneRoot, hasCloudCredentials: () => true });

    expect(planOneRoot).not.toHaveBeenCalled();
    expect(result.ran).toBe(false);
    expect(JSON.stringify(result)).toContain("not run");
    expect(JSON.stringify(result)).toContain("pull request #7 comes from a fork");
    expect(JSON.stringify(result)).not.toContain("no cloud credentials");
  });
});

describe("runPlan on a local server started without --trust-tree", () => {
  afterEach(() => resetTreeTrust());
  const ctx = { payload: { cwd: "." }, toolState: {}, tmpdir: "." } as unknown as LocalToolContext;

  it("does not hand the ambient cloud credentials to terraform", async () => {
    applyLocalTreeTrust({ trustTree: false, surface: "arkwarden mcp" });
    const planOneRoot = vi.fn();
    const result = await runPlan(ctx, { planOneRoot, hasCloudCredentials: () => true });
    expect(planOneRoot).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).toContain("untrusted_tree");
  });
});

describe("collectCloudCredentials", () => {
  const touched = [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "GEMINI_API_KEY",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "AWS_BEARER_TOKEN_BEDROCK",
    "AWS_REGION",
    "ANTHROPIC_FEDERATION_RULE_ID",
    "ANTHROPIC_ORGANIZATION_ID",
    "ANTHROPIC_IDENTITY_TOKEN_FILE",
    "ANTHROPIC_SERVICE_ACCOUNT_ID",
    "ANTHROPIC_WORKSPACE_ID",
  ];
  const saved: Record<string, string | undefined> = {};
  for (const k of touched) saved[k] = process.env[k];

  afterEach(() => {
    for (const k of touched) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("passes real cloud creds to terraform but NOT LLM/provider secret keys", () => {
    process.env.AWS_ACCESS_KEY_ID = "akia";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    process.env.GOOGLE_APPLICATION_CREDENTIALS = "/creds.json";
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "gemini-key"; // must NOT leak (Gemini LLM key)
    process.env.GEMINI_API_KEY = "gemini-key-2"; // must NOT leak
    process.env.ANTHROPIC_API_KEY = "anthropic-key"; // must NOT leak
    process.env.OPENAI_API_KEY = "openai-key"; // must NOT leak (BYOK is multi-provider)
    process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-key"; // must NOT leak — Bedrock LLM key, despite AWS_ prefix
    process.env.AWS_REGION = "eu-west-1"; // MUST pass — a legit terraform/cloud setting

    const env = collectCloudCredentials();
    expect(env.AWS_ACCESS_KEY_ID).toBe("akia");
    expect(env.AWS_SECRET_ACCESS_KEY).toBe("secret");
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBe("/creds.json");
    expect(env.AWS_REGION).toBe("eu-west-1");
    expect(env.GOOGLE_GENERATIVE_AI_API_KEY).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.AWS_BEARER_TOKEN_BEDROCK).toBeUndefined();
  });

  it("drops the Anthropic federation settings and the token file path", () => {
    process.env.AWS_ACCESS_KEY_ID = "akia";
    process.env.ANTHROPIC_FEDERATION_RULE_ID = "fdrl_123";
    process.env.ANTHROPIC_ORGANIZATION_ID = "org-456";
    process.env.ANTHROPIC_IDENTITY_TOKEN_FILE = "/tmp/runner/identity-token";
    process.env.ANTHROPIC_SERVICE_ACCOUNT_ID = "svac_1";
    process.env.ANTHROPIC_WORKSPACE_ID = "wrkspc_1";

    const env = collectCloudCredentials();
    expect(env.AWS_ACCESS_KEY_ID).toBe("akia");
    expect(Object.keys(env).filter((k) => k.startsWith("ANTHROPIC_"))).toEqual([]);
    expect(JSON.stringify(env)).not.toContain("identity-token");
  });
});

describe("runPlan records what needs a person, and keeps it", () => {
  const cleanSummary = {
    add: 0,
    change: 0,
    destroy: 0,
    changed: [],
    destructive: [],
    hasDestroyOrReplace: false,
    moved: [],
  };

  it("does not let a later clean plan clear an earlier escalation", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "plan-sticky-"));
    try {
      writeFileSync(join(dir, "main.tf"), "");
      const toolState = {};
      const ctx = { payload: { cwd: dir }, toolState, tmpdir: dir } as unknown as LocalToolContext;
      const run = (stable: boolean) =>
        runPlan(ctx, {
          hasCloudCredentials: () => true,
          planOneRoot: vi.fn(async () => ({ ran: true, summary: cleanSummary, stable })),
        });

      await run(false);
      const session = (toolState as { scanSession?: { escalation?: { plan?: string[] } } })
        .scanSession;
      expect(session?.escalation?.plan).toEqual(["non-deterministic plan (perpetual-diff smell)"]);

      // the agent edits and plans again: the second plan is clean, the first reason stays
      await run(true);
      expect(session?.escalation?.plan).toEqual(["non-deterministic plan (perpetual-diff smell)"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("planOneRoot's init", () => {
  it("is told to upgrade only when the caller asks (UpdateDependencies)", async () => {
    const mod = await import("#app/mcp/terraform/tools/plan");
    const sub = await import("#app/scan/index");
    const seen: string[][] = [];
    const spy = vi.spyOn(sub, "runTfAsync").mockImplementation(async (args: string[]) => {
      seen.push(args);
      return { status: 1, stdout: "", stderr: "stop here", missing: false } as never;
    });
    try {
      await mod.planOneRoot(".", {}, undefined, true);
      await mod.planOneRoot(".", {}, undefined, false);
      expect(seen[0]).toEqual(["init", "-input=false", "-no-color", "-upgrade"]);
      expect(seen[1]).toEqual(["init", "-input=false", "-no-color"]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("terraform_plan in an Action run: it never runs terraform, it reads a bound bundle", () => {
  let dir: string;
  let toolState: Record<string, any>;
  const savedBundle = process.env.ARKWARDEN_PLAN_BUNDLE_PATH;
  const savedDigest = process.env.ARKWARDEN_PLAN_BUNDLE_SHA256;
  const digestOf = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  /** point the environment at a bundle file, with the digest the plan job would have reported. */
  const point = (path: string, digest: string = digestOf(path)) => {
    process.env.ARKWARDEN_PLAN_BUNDLE_PATH = path;
    process.env.ARKWARDEN_PLAN_BUNDLE_SHA256 = digest;
  };
  const ctx = () =>
    ({
      payload: { cwd: dir, allowReplace: [] },
      toolState,
      tmpdir: dir,
    }) as unknown as LocalToolContext;
  const session = () => toolState.scanSession as Record<string, any> | undefined;

  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
      cwd: dir,
      encoding: "utf8",
    }).trim();

  const rc = (address: string, actions: string[]) => ({
    address,
    mode: "managed",
    type: address.split(".").at(-2),
    name: address.split(".").at(-1),
    change: { actions, before: { a: 1 }, after: { a: 2 }, after_unknown: {} },
  });
  const planDoc = (changes: unknown[]) =>
    JSON.stringify({ format_version: "1.2", resource_changes: changes });

  /** a bundle of the tree as it stands, written to disk and pointed at by the environment. */
  const supplyBundle = (
    changes: unknown[] = [rc("aws_sqs_queue.q", ["create"])],
    over: { sha?: string; fingerprint?: string; stable?: boolean } = {},
  ) => {
    const bundle = buildPlanBundle({
      sha: over.sha ?? git("rev-parse", "HEAD"),
      fingerprint: over.fingerprint ?? planTreeFingerprint(dir),
      roots: [{ dir: ".", stable: over.stable ?? true, showJson: planDoc(changes) }],
    });
    const path = join(dir, "..", `bundle-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(path, serializePlanBundle(bundle));
    point(path);
    return path;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "plan-bundle-tool-"));
    git("init", "-q");
    writeFileSync(join(dir, "main.tf"), 'resource "aws_sqs_queue" "q" {}\n');
    git("add", ".");
    git("commit", "-qm", "init");
    toolState = {};
    delete process.env.ARKWARDEN_PLAN_BUNDLE_PATH;
    delete process.env.ARKWARDEN_PLAN_BUNDLE_SHA256;
  });
  afterEach(() => {
    if (savedBundle === undefined) delete process.env.ARKWARDEN_PLAN_BUNDLE_PATH;
    else process.env.ARKWARDEN_PLAN_BUNDLE_PATH = savedBundle;
    if (savedDigest === undefined) delete process.env.ARKWARDEN_PLAN_BUNDLE_SHA256;
    else process.env.ARKWARDEN_PLAN_BUNDLE_SHA256 = savedDigest;
    rmSync(dir, { recursive: true, force: true });
  });

  const planOneRoot = vi.fn();
  const runners = { planOneRoot, hasCloudCredentials: () => true };

  it("skips with plan_in_credentials_job when no bundle was supplied, even with credentials in hand", async () => {
    planOneRoot.mockClear();
    const r = await runPlanForRun(ctx(), runners);
    expect(r.ran).toBe(false);
    expect(JSON.stringify(r)).toContain("plan_in_credentials_job");
    expect(JSON.stringify(r)).toMatch(/plan-bundle/);
    expect(planOneRoot).not.toHaveBeenCalled();
    expect(session()?.plannedDestroy).toBeUndefined();
  });

  it("fills the same session fields from a bundle bound to this commit and tree, and returns no plan_text", async () => {
    planOneRoot.mockClear();
    supplyBundle([
      rc("aws_sqs_queue.q", ["create"]),
      rc("aws_db_instance.main", ["delete", "create"]),
    ]);
    const r = await runPlanForRun(ctx(), runners);

    expect(planOneRoot).not.toHaveBeenCalled();
    expect(r.ran).toBe(true);
    expect(r.plan_text).toBeUndefined();
    expect(r.roots_planned).toEqual(["."]);
    expect(r.to_add).toBe(2);
    expect(r.to_destroy).toBe(1);
    expect(r.stateful_destructive.map((s: { address: string }) => s.address)).toEqual([
      "aws_db_instance.main",
    ]);
    expect(r.needs_human).toBe(true);
    expect(session()?.plannedDestroy?.stateful).toHaveLength(1);
    expect(session()?.lastPlanTotals).toEqual({
      to_add: 2,
      to_change: 0,
      to_destroy: 1,
      destructive: 1,
    });
    expect(session()?.lastPlanFingerprint).toBe(planTreeFingerprint(dir));
    expect(session()?.lastPlanRoots).toEqual({ planned: ["."], all: ["."] });
    expect(session()?.lastPlanFromBundle).toBe(true);
    expect(session()?.lastPlanCommit).toBe(git("rev-parse", "HEAD"));
    expect(session()?.escalation?.plan).toContain(
      "1 stateful resource(s) would be destroyed/replaced",
    );
  });

  it("returns the same fields an executed plan returns, bar plan_text", async () => {
    const clean = {
      add: 0,
      change: 0,
      destroy: 0,
      changed: [],
      destructive: [],
      hasDestroyOrReplace: false,
      moved: [],
    };
    const executed = await runPlan(ctx(), {
      hasCloudCredentials: () => true,
      planOneRoot: vi.fn(async () => ({ ran: true, summary: clean, stable: true, planText: "x" })),
    });
    toolState = {};
    supplyBundle([]);
    const bundled = await runPlanForRun(ctx(), runners);
    expect(Object.keys(bundled).sort()).toEqual(
      Object.keys(executed)
        .filter((k) => k !== "plan_text")
        .sort(),
    );
  });

  it("applies allow_replace to a bundle's stateful destroy, as the push-time gate will", async () => {
    supplyBundle([rc("aws_db_instance.main", ["delete", "create"])]);
    const blocked = await runPlanForRun(ctx(), runners);
    expect(blocked.blocked_destructive).toHaveLength(1);
    toolState = {};
    const allowed = await runPlanForRun(
      {
        ...ctx(),
        payload: { cwd: dir, allowReplace: ["aws_db_instance.main"] },
      } as LocalToolContext,
      runners,
    );
    expect(allowed.blocked_destructive).toBeUndefined();
  });

  it("refuses a bundle of another commit, and records nothing from it", async () => {
    supplyBundle([rc("aws_sqs_queue.q", ["create"])], { sha: "f".repeat(40) });
    const r = await runPlanForRun(ctx(), runners);
    expect(r.ran).toBe(false);
    expect(JSON.stringify(r)).toContain("plan_in_credentials_job");
    expect(JSON.stringify(r)).toMatch(/commit/);
    expect(session()?.plannedDestroy).toBeUndefined();
    expect(session()?.lastPlanFingerprint).toBeUndefined();
  });

  it("refuses a bundle once the tree was edited, even at the same commit", async () => {
    supplyBundle();
    writeFileSync(join(dir, "main.tf"), 'resource "aws_sqs_queue" "q" { name = "edited" }\n');
    const r = await runPlanForRun(ctx(), runners);
    expect(r.ran).toBe(false);
    expect(JSON.stringify(r)).toMatch(/different tree/);
    expect(session()?.plannedDestroy).toBeUndefined();
  });

  it("refuses a file that is not a bundle, a missing one, and a plan that was not redacted", async () => {
    point(join(dir, "..", "x"), "0".repeat(64));
    process.env.ARKWARDEN_PLAN_BUNDLE_PATH = join(dir, "nope.json");
    expect((await runPlanForRun(ctx(), runners)).ran).toBe(false);

    const junk = join(dir, "..", "junk.json");
    writeFileSync(junk, "{}");
    point(junk);
    expect((await runPlanForRun(ctx(), runners)).ran).toBe(false);

    const path = supplyBundle();
    const doc = JSON.parse(readFileSync(path, "utf8"));
    delete doc.roots[0].plan.arkwarden_redacted;
    writeFileSync(path, JSON.stringify(doc));
    point(path);
    const r = await runPlanForRun(ctx(), runners);
    expect(r.ran).toBe(false);
    expect(JSON.stringify(r)).toMatch(/not redacted/);
  });

  describe("authentication of the bundle", () => {
    const refused = async () => {
      planOneRoot.mockClear();
      const r = await runPlanForRun(ctx(), runners);
      expect(r.ran).toBe(false);
      expect(JSON.stringify(r)).toContain("plan_in_credentials_job");
      expect(planOneRoot).not.toHaveBeenCalled();
      expect(session()?.plannedDestroy).toBeUndefined();
      expect(session()?.lastPlanRoots).toBeUndefined();
      expect(session()?.lastPlanFromBundle).toBeUndefined();
      return JSON.stringify(r);
    };

    it("refuses a bundle with no digest to verify it against, however well it binds", async () => {
      supplyBundle();
      delete process.env.ARKWARDEN_PLAN_BUNDLE_SHA256;
      expect(await refused()).toMatch(/digest/);
    });

    it("refuses a digest that is not a sha256", async () => {
      const path = supplyBundle();
      point(path, "abc123");
      expect(await refused()).toMatch(/digest/);
    });

    it("refuses a bundle whose bytes do not hash to the digest the plan job reported", async () => {
      const path = supplyBundle();
      point(
        path,
        digestOf(path).replace(/^./, (c) => (c === "0" ? "1" : "0")),
      );
      expect(await refused()).toMatch(/does not match the digest/);
    });

    it("refuses a bundle swapped after the digest was taken", async () => {
      const path = supplyBundle([rc("aws_sqs_queue.q", ["create"])]);
      const digest = digestOf(path);
      const forged = JSON.parse(readFileSync(path, "utf8"));
      forged.roots[0].plan.resource_changes = [];
      writeFileSync(path, JSON.stringify(forged));
      point(path, digest);
      expect(await refused()).toMatch(/does not match the digest/);
    });

    it("compares the digest case-insensitively and ignoring whitespace", async () => {
      const path = supplyBundle();
      point(path, `  ${digestOf(path).toUpperCase()}\n`);
      expect((await runPlanForRun(ctx(), runners)).ran).toBe(true);
    });

    it("refuses a bundle inside the workspace, even one with the right digest", async () => {
      supplyBundle();
      const inside = join(dir, "bundle.json");
      writeFileSync(inside, readFileSync(process.env.ARKWARDEN_PLAN_BUNDLE_PATH as string));
      point(inside);
      expect(await refused()).toMatch(/where the agent can write/);
    });

    it("refuses a bundle inside GITHUB_WORKSPACE or the run's scratch directory", async () => {
      const path = supplyBundle();
      const other = mkdtempSync(join(tmpdir(), "plan-bundle-ws-"));
      const saved = process.env.GITHUB_WORKSPACE;
      try {
        process.env.GITHUB_WORKSPACE = other;
        const inWs = join(other, "b.json");
        writeFileSync(inWs, readFileSync(path));
        point(inWs);
        expect(await refused()).toMatch(/where the agent can write/);

        delete process.env.GITHUB_WORKSPACE;
        const scratch = join(other, "scratch");
        mkdirSync(scratch);
        const inScratch = join(scratch, "b.json");
        writeFileSync(inScratch, readFileSync(path));
        point(inScratch);
        const scratchCtx = { ...ctx(), tmpdir: scratch } as unknown as LocalToolContext;
        const r = await runPlanForRun(scratchCtx, runners);
        expect(r.ran).toBe(false);
        expect(JSON.stringify(r)).toMatch(/where the agent can write/);
      } finally {
        if (saved === undefined) delete process.env.GITHUB_WORKSPACE;
        else process.env.GITHUB_WORKSPACE = saved;
        rmSync(other, { recursive: true, force: true });
      }
    });

    it("refuses a symlink to a bundle, and a directory", async () => {
      const path = supplyBundle();
      const link = join(dir, "..", `link-${Math.random().toString(36).slice(2)}.json`);
      symlinkSync(path, link);
      point(link, digestOf(path));
      expect(await refused()).toMatch(/regular file/);

      point(dir, "a".repeat(64));
      expect(await refused()).toMatch(/regular file/);
    });
  });

  it("leaves an earlier plan's facts alone when a later bundle is refused", async () => {
    supplyBundle();
    await runPlanForRun(ctx(), runners);
    const before = session()?.lastPlanFingerprint;
    process.env.ARKWARDEN_PLAN_BUNDLE_PATH = join(dir, "gone.json");
    await runPlanForRun(ctx(), runners);
    expect(session()?.lastPlanFingerprint).toBe(before);
  });

  it("does not record a tree edited while terraform was running as planned", async () => {
    await runPlan(ctx(), {
      hasCloudCredentials: () => true,
      planOneRoot: vi.fn(async () => {
        writeFileSync(join(dir, "main.tf"), "# removed\n");
        const summary = {
          add: 0,
          change: 0,
          destroy: 0,
          changed: [],
          destructive: [],
          hasDestroyOrReplace: false,
          moved: [],
        };
        return { ran: true, summary, stable: true };
      }),
    });
    expect(session()?.lastPlanFingerprint).not.toBe(planTreeFingerprint(dir));
    expect(isUnfingerprintable(session()?.lastPlanFingerprint)).toBe(true);
    expect(session()?.lastPlanCommit).toBeUndefined();
  });

  it("is where a local --trust-tree session still executes terraform", async () => {
    planOneRoot.mockReset();
    planOneRoot.mockResolvedValue({
      ran: true,
      summary: {
        add: 0,
        change: 0,
        destroy: 0,
        changed: [],
        destructive: [],
        hasDestroyOrReplace: false,
        moved: [],
      },
      stable: true,
    });
    const r = await runPlanForRun({ ...ctx(), planExecutes: true } as LocalToolContext, runners);
    expect(planOneRoot).toHaveBeenCalled();
    expect(r.ran).toBe(true);
    // a clean tree: the plan covered the HEAD commit
    expect(session()?.lastPlanCommit).toBe(git("rev-parse", "HEAD"));
    // one over uncommitted edits is covered by no commit
    writeFileSync(join(dir, "main.tf"), "# edited\n");
    await runPlanForRun({ ...ctx(), planExecutes: true } as LocalToolContext, runners);
    expect(session()?.lastPlanCommit).toBeUndefined();
  });

  it("covers no commit when a gitignored file Terraform reads sits in the tree", async () => {
    planOneRoot.mockReset();
    planOneRoot.mockResolvedValue({
      ran: true,
      summary: {
        add: 0,
        change: 0,
        destroy: 0,
        changed: [],
        destructive: [],
        hasDestroyOrReplace: false,
        moved: [],
      },
      stable: true,
    });
    writeFileSync(join(dir, ".gitignore"), "*.tfvars\n*.log\n.terraform/\n");
    git("add", ".gitignore");
    git("commit", "-qm", "ignore");
    const local = { ...ctx(), planExecutes: true } as LocalToolContext;

    // an ignored file Terraform never reads leaves the tree the commit
    writeFileSync(join(dir, "notes.log"), "x\n");
    mkdirSync(join(dir, ".terraform", "providers"), { recursive: true });
    writeFileSync(join(dir, ".terraform", "providers", "p"), "x\n");
    await runPlanForRun(local, runners);
    expect(session()?.lastPlanCommit).toBe(git("rev-parse", "HEAD"));

    // an ignored *.tfvars feeds the plan values no commit holds
    writeFileSync(join(dir, "prod.tfvars"), 'size = "big"\n');
    await runPlanForRun(local, runners);
    expect(session()?.lastPlanCommit).toBeUndefined();
    rmSync(join(dir, "prod.tfvars"));

    // so do module sources fetched into .terraform/modules
    mkdirSync(join(dir, ".terraform", "modules", "vpc"), { recursive: true });
    writeFileSync(join(dir, ".terraform", "modules", "vpc", "main.tf"), "# fetched\n");
    await runPlanForRun(local, runners);
    expect(session()?.lastPlanCommit).toBeUndefined();
  });
});
