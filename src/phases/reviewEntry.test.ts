import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FindingDisclosure } from "#app/host/visibility";
import { captureGateScan } from "#app/mcp/terraform/gateScanSession";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import {
  classifyReviewEntry,
  findReviewOfHead,
  runReviewWithoutAgent,
} from "#app/phases/reviewEntry";
import {
  buildConcern,
  type GateDelta,
  isReviewedTerraformFile,
  type PullRequestRunContext,
} from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import type { ResolvedPayload } from "#app/utils/config/payload";
import type { PrCommentRunContext } from "#app/utils/github/prCommentEvent";
import { finalizeWithoutAgent, inconclusiveGateFailure } from "#app/utils/run/runLifecycle";

vi.mock("#app/mcp/terraform/gateScanSession", () => ({ captureGateScan: vi.fn(async () => {}) }));
vi.mock("#app/utils/run/runLifecycle", () => ({
  finalizeWithoutAgent: vi.fn(async () => {}),
  inconclusiveGateFailure: vi.fn((): string | undefined => undefined),
}));
vi.mock("#app/utils/setup/setup", () => ({ sharedTempDirectory: vi.fn(() => "/tmp/iw") }));

const PR: PullRequestRunContext = {
  number: 42,
  action: "opened",
  draft: false,
  fork: false,
  baseSha: "2".repeat(40),
  headSha: "1".repeat(40),
  baseRef: "main",
};

const payload = (
  pr: Partial<PullRequestRunContext> | undefined,
  mode = "TerraformCodeReview",
  prComment?: PrCommentRunContext,
) =>
  ({ mode, cwd: "/repo", pullRequest: pr && { ...PR, ...pr }, prComment }) as Pick<
    ResolvedPayload,
    "mode" | "pullRequest" | "prComment" | "cwd"
  >;

const COMMENT: PrCommentRunContext = {
  number: 42,
  commentId: 7,
  body: "@arkwarden apply",
  author: "dev",
  association: "MEMBER",
};

describe("classifyReviewEntry", () => {
  const tf = () => ["infra/main.tf", "README.md"];

  it("reviews a same-repo PR that changes Terraform", () => {
    expect(classifyReviewEntry(payload({}), tf)).toMatchObject({ kind: "review" });
  });

  it("skips a draft before looking at the diff", () => {
    const changed = vi.fn(tf);
    expect(classifyReviewEntry(payload({ draft: true }), changed)).toMatchObject({ kind: "skip" });
    expect(changed).not.toHaveBeenCalled();
  });

  it("skips a diff with no Terraform, fork or not", () => {
    const docs = () => ["README.md", "docs/a.md"];
    const unread = () => false;
    expect(classifyReviewEntry(payload({}), docs, unread)).toMatchObject({
      kind: "skip",
      reason: expect.stringContaining("no Terraform"),
    });
    expect(classifyReviewEntry(payload({ fork: true }), docs, unread).kind).toBe("skip");
  });

  it("does not skip a change to scanner settings", () => {
    for (const file of [".checkov.yaml", "infra/.trivyignore", ".tflint.hcl", ".arkwarden.yml"]) {
      expect(classifyReviewEntry(payload({}), () => [file]).kind).toBe("review");
    }
    const workflow = () => [".github/workflows/trivy.yml"];
    expect(classifyReviewEntry(payload({}), workflow, () => false).kind).toBe("skip");
  });

  it("never reads an unknown diff as 'no Terraform'", () => {
    expect(classifyReviewEntry(payload({}), () => null).kind).toBe("review");
  });

  it("scans a fork without a model", () => {
    expect(classifyReviewEntry(payload({ fork: true }), tf).kind).toBe("scan-only");
  });

  it("routes an apply comment to the apply, and any other comment nowhere", () => {
    expect(classifyReviewEntry(payload(undefined, undefined, COMMENT), tf)).toEqual({
      kind: "apply",
      comment: COMMENT,
    });
    const chat = { ...COMMENT, body: "thanks for the review" };
    expect(classifyReviewEntry(payload(undefined, undefined, chat), tf).kind).toBe("none");
    expect(classifyReviewEntry(payload(undefined, "Remediate", COMMENT), tf).kind).toBe("none");
  });

  it("leaves every other run alone", () => {
    expect(classifyReviewEntry(payload(undefined), tf).kind).toBe("none");
    expect(classifyReviewEntry(payload({}, "Remediate"), tf).kind).toBe("none");
    expect(classifyReviewEntry({ ...payload({}), mode: undefined }, tf).kind).toBe("none");
  });
});

describe("isReviewedTerraformFile", () => {
  it.each([
    "main.tf",
    "env/prod.tfvars",
    "stack.tf.json",
    "x.tfvars.json",
    ".terraform.lock.hcl",
    "infra/.terraform.lock.hcl",
    "main.tofu",
  ])("covers %s", (f) => expect(isReviewedTerraformFile(f)).toBe(true));

  it.each(["README.md", "app/main.go", "terraform.lock.hcl.bak", ".github/workflows/ci.yml"])(
    "does not cover %s",
    (f) => expect(isReviewedTerraformFile(f)).toBe(false),
  );
});

describe("runReviewWithoutAgent", () => {
  beforeEach(() => vi.clearAllMocks());

  // a private repository's run: the summary names findings
  const input = (findingDetails: FindingDisclosure = "all") => ({
    payload: { cwd: "/repo", requiredControls: undefined } as unknown as ResolvedPayload,
    toolState: { findingDetails } as ToolState,
  });

  it("a skip writes why and still emits the gate outputs", async () => {
    const run = input();
    const result = await runReviewWithoutAgent(
      { kind: "skip", pr: { ...PR, draft: true }, reason: "the pull request is a draft" },
      run,
    );
    expect(result).toEqual({ success: true });
    expect(captureGateScan).not.toHaveBeenCalled();
    expect(finalizeWithoutAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: expect.stringContaining("Not reviewed: the pull request is a draft"),
        noTerraformChanged: false,
      }),
    );
  });

  it("a fork scan fails the step on an inconclusive gate only when block_on_inconclusive is on", async () => {
    const message = "block_on_inconclusive: findings-gate is inconclusive (trivy did not run).";
    const run = {
      payload: { cwd: "/repo", blockOnInconclusive: true } as unknown as ResolvedPayload,
      toolState: {} as ToolState,
    };
    const entry = { kind: "scan-only", pr: { ...PR, fork: true } } as const;

    vi.mocked(inconclusiveGateFailure).mockReturnValueOnce(message);
    expect(await runReviewWithoutAgent(entry, run)).toEqual({ success: false, error: message });
    expect(inconclusiveGateFailure).toHaveBeenCalledWith(run.toolState, true);

    // nothing inconclusive (or the input off): the scan-only run still succeeds.
    expect(await runReviewWithoutAgent(entry, run)).toEqual({ success: true });
  });

  it("hands the run's show_findings and mode to the finalize step, on a skip and a fork scan", async () => {
    const run = {
      payload: {
        cwd: "/repo",
        mode: "TerraformCodeReview",
        showFindings: "never",
      } as unknown as ResolvedPayload,
      toolState: { findingDetails: "all" } as ToolState,
    };
    const presentation = { mode: "TerraformCodeReview", showFindings: "never" };
    await runReviewWithoutAgent({ kind: "skip", pr: PR, reason: "a draft" }, run);
    await runReviewWithoutAgent({ kind: "scan-only", pr: { ...PR, fork: true } }, run);
    expect(vi.mocked(finalizeWithoutAgent).mock.calls.map(([i]) => i.presentation)).toEqual([
      presentation,
      presentation,
    ]);
  });

  it("a review the free model may not serve is scanned without a model, and says why", async () => {
    const run = {
      payload: { cwd: "/repo", mode: "TerraformCodeReview" } as unknown as ResolvedPayload,
      toolState: {} as ToolState,
    };
    const withoutModel = "no model reviewed this pull request; set allow_free_model: true";
    expect(await runReviewWithoutAgent({ kind: "scan-only", pr: PR, withoutModel }, run)).toEqual({
      success: true,
    });
    expect(vi.mocked(finalizeWithoutAgent).mock.calls.at(-1)?.[0].summary).toContain(withoutModel);
    expect(vi.mocked(finalizeWithoutAgent).mock.calls.at(-1)?.[0].summary).not.toContain("fork");
  });

  it("a PR with no Terraform tells the gate it passes; a draft does not", async () => {
    const docs = classifyReviewEntry(
      payload({}),
      () => ["README.md"],
      () => false,
    );
    expect(docs).toMatchObject({ kind: "skip", noTerraform: true });
    if (docs.kind !== "skip") throw new Error("expected a skip");
    await runReviewWithoutAgent(docs, input());
    expect(finalizeWithoutAgent).toHaveBeenCalledWith(
      expect.objectContaining({ noTerraformChanged: true }),
    );
  });

  const forkDelta = () => {
    const added = buildConcern({
      source: "trivy",
      rule: "AVD-AWS-0088",
      file: "main.tf",
      line: 4,
      severity: "high",
      category: "security",
      evidence: "bucket has no encryption",
      remediation_hint: null,
    });
    const delta: GateDelta = {
      baseSha: PR.baseSha,
      headSha: PR.headSha,
      introduced: [{ concern: added, address: "aws_s3_bucket.audit" }],
      resolved: [],
      unchanged: [],
    };
    vi.mocked(captureGateScan).mockImplementationOnce(async (ctx) => {
      scanSessionOf(ctx.toolState).gateConcerns = [added];
      scanSessionOf(ctx.toolState).gateDelta = delta;
    });
  };

  it("a fork of a public repository (details: auto) gets a summary that names what it introduced", async () => {
    forkDelta();
    await runReviewWithoutAgent(
      { kind: "scan-only", pr: { ...PR, fork: true } },
      input("introduced"),
    );
    const summary = vi.mocked(finalizeWithoutAgent).mock.calls[0]?.[0].summary ?? "";
    expect(summary).toContain("| 1 | 0 | 0 | ❌ fail |");
    expect(summary).toContain(
      "| high | `trivy:AVD-AWS-0088` | `main.tf:4` | `aws_s3_bucket.audit` |",
    );
    expect(summary).not.toContain("`details: full`");
  });

  it("a fork with details: counts gets a summary that counts the delta and names nothing", async () => {
    forkDelta();
    await runReviewWithoutAgent({ kind: "scan-only", pr: { ...PR, fork: true } }, input("none"));
    const summary = vi.mocked(finalizeWithoutAgent).mock.calls[0]?.[0].summary ?? "";
    expect(summary).toContain("| 1 | 0 | 0 | ❌ fail |");
    expect(summary).toContain("`details: full`");
    for (const named of ["AVD-AWS-0088", "main.tf", "aws_s3_bucket.audit", "encryption"]) {
      expect(summary).not.toContain(named);
    }
  });

  it("a fork scans base and head and summarises the delta", async () => {
    const added = buildConcern({
      source: "trivy",
      rule: "AVD-AWS-0088",
      file: "main.tf",
      line: 4,
      severity: "high",
      category: "security",
      evidence: "bucket has no encryption",
      remediation_hint: null,
    });
    const delta: GateDelta = {
      baseSha: PR.baseSha,
      headSha: PR.headSha,
      introduced: [{ concern: added, address: "aws_s3_bucket.audit" }],
      resolved: [],
      unchanged: [],
    };
    vi.mocked(captureGateScan).mockImplementationOnce(async (ctx) => {
      scanSessionOf(ctx.toolState).gateConcerns = [added];
      scanSessionOf(ctx.toolState).gateDelta = delta;
    });
    const run = input();

    await runReviewWithoutAgent({ kind: "scan-only", pr: { ...PR, fork: true } }, run);

    expect(captureGateScan).toHaveBeenCalledWith(
      expect.objectContaining({ tmpdir: "/tmp/iw" }),
      undefined,
      expect.objectContaining({ baseSha: PR.baseSha }),
    );
    const summary = vi.mocked(finalizeWithoutAgent).mock.calls[0]?.[0].summary ?? "";
    expect(summary).toContain("comes from a fork, so no model ran");
    // terraform init/validate/plan are said to be NOT RUN on a fork, never left to read as a pass
    expect(summary).toContain("were **not run**");
    expect(summary).toContain("neither a pass nor a failure");
    expect(summary).toContain("| 1 | 0 | 0 | ❌ fail |");
    expect(summary).toContain("`aws_s3_bucket.audit`");
  });

  it("a fork whose base is missing says the comparison was lost", async () => {
    vi.mocked(captureGateScan).mockImplementationOnce(async (ctx) => {
      scanSessionOf(ctx.toolState).gateConcerns = [];
    });
    await runReviewWithoutAgent({ kind: "scan-only", pr: { ...PR, fork: true } }, input());
    const summary = vi.mocked(finalizeWithoutAgent).mock.calls[0]?.[0].summary ?? "";
    expect(summary).toContain("The base could not be scanned");
  });
});

describe("findReviewOfHead", () => {
  const octokit = (reviews: unknown[]) =>
    ({ paginate: vi.fn(async () => reviews), rest: { pulls: { listReviews: vi.fn() } } }) as never;
  const review = (over: Record<string, unknown>) => ({
    commit_id: PR.headSha,
    user: { login: "github-actions[bot]", type: "Bot" },
    body: "**✅ Passes the gate**\n\n<!-- ARKWARDEN_DIVIDER_DO_NOT_REMOVE_PLZ -->",
    html_url: "https://github.test/r/1",
    ...over,
  });
  const find = (reviews: unknown[]) =>
    findReviewOfHead({ octokit: octokit(reviews), owner: "o", name: "r", pr: PR });

  it("finds the engine's review of this exact head", async () => {
    expect(await find([review({})])).toBe("https://github.test/r/1");
  });

  it("ignores a thread reply's empty review, an older commit, and a person's review", async () => {
    expect(
      await find([
        review({ body: "" }),
        review({ commit_id: "9".repeat(40) }),
        review({ user: { login: "dev", type: "User" } }),
      ]),
    ).toBeUndefined();
  });
});

describe("a pull request that changes no .tf file", () => {
  const decide = (changed: string[], mayRead: boolean, over = {}) =>
    classifyReviewEntry(
      payload(over),
      () => changed,
      () => mayRead,
    );

  it("never calls a .tofu.json change one with no Terraform", () => {
    expect(decide(["extra.tofu.json"], false).kind).toBe("review");
  });

  it("scans rather than passes when the configuration may read a changed file", () => {
    const entry = decide(["policy.json"], true);
    expect(entry).toMatchObject({ kind: "scan-only", withoutModel: expect.any(String) });
    expect(decide(["policy.json"], true, { fork: true })).not.toHaveProperty("withoutModel");
  });

  it("still skips when it may not", () => {
    expect(decide(["app/main.go"], false)).toMatchObject({ kind: "skip", noTerraform: true });
  });
});
