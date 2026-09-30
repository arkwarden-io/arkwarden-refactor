import { beforeEach, describe, expect, it, vi } from "vitest";
import { captureGateScan } from "#app/mcp/terraform/gateScan";
import type { GateDelta } from "#app/mcp/terraform/scanDelta";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { buildConcern } from "#app/mcp/terraform/types";
import {
  classifyReviewEntry,
  isReviewedTerraformFile,
  runReviewWithoutAgent,
} from "#app/phases/reviewEntry";
import type { ToolState } from "#app/toolState";
import type { ResolvedPayload } from "#app/utils/config/payload";
import type { PullRequestRunContext } from "#app/utils/github/pullRequestEvent";
import { finalizeWithoutAgent } from "#app/utils/run/runLifecycle";

vi.mock("#app/mcp/terraform/gateScan", () => ({ captureGateScan: vi.fn(async () => {}) }));
vi.mock("#app/utils/run/runLifecycle", () => ({ finalizeWithoutAgent: vi.fn(async () => {}) }));
vi.mock("#app/utils/setup/setup", () => ({ createTempDirectory: vi.fn(() => "/tmp/iw") }));

const PR: PullRequestRunContext = {
  number: 42,
  action: "opened",
  draft: false,
  fork: false,
  baseSha: "2".repeat(40),
  headSha: "1".repeat(40),
  baseRef: "main",
};

const payload = (pr: Partial<PullRequestRunContext> | undefined, mode = "TerraformCodeReview") =>
  ({ mode, cwd: "/repo", pullRequest: pr && { ...PR, ...pr } }) as Pick<
    ResolvedPayload,
    "mode" | "pullRequest" | "cwd"
  >;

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
    expect(classifyReviewEntry(payload({}), docs)).toMatchObject({
      kind: "skip",
      reason: expect.stringContaining("no Terraform"),
    });
    expect(classifyReviewEntry(payload({ fork: true }), docs).kind).toBe("skip");
  });

  it("never reads an unknown diff as 'no Terraform'", () => {
    expect(classifyReviewEntry(payload({}), () => null).kind).toBe("review");
  });

  it("scans a fork without a model", () => {
    expect(classifyReviewEntry(payload({ fork: true }), tf).kind).toBe("scan-only");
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

  const input = () => ({
    payload: { cwd: "/repo", requiredControls: undefined } as unknown as ResolvedPayload,
    toolState: {} as ToolState,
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
      }),
    );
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
