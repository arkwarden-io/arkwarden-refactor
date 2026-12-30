import { $ } from "@arkwarden/sandbox/shell";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pickBaseBranch, resolveBaseBranch } from "#app/mcp/baseBranch";
import { DRAFT_NOTICE_MARKER } from "#app/mcp/draftNotice";
import {
  assertChangeValidatedAndProven,
  assertHeadPushedThisRun,
  assertNotAlreadyProposed,
  assertRefactorEquivalence,
  assertRemediationVerified,
  assertUnderOpenPrCaps,
  assertUnderPrCap,
  changedFilesSinceRunStart,
  enforceRequiredPrLabels,
  planDeferred,
  recordRemediationPrOpened,
  runStartSha,
} from "#app/mcp/guardrails";
import {
  appendSelectionReasons,
  CreatePullRequestTool,
  UpdatePullRequestBodyTool,
} from "#app/mcp/pr";
import type { ToolContext } from "#app/mcp/server";
import type { ToolState } from "#app/toolState";
import { ARKWARDEN_DIVIDER } from "#app/utils/github/buildArkwardenFooter";
import { patchWorkflowRunFields } from "#app/utils/github/patchWorkflowRunFields";

vi.mock("@arkwarden/sandbox/shell", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@arkwarden/sandbox/shell")>()),
  $: vi.fn(() => "feature-branch"),
}));

// the files a pushed diff changed are read in one batch; answer it from the
// `git show <ref>:<path>` mock the tests drive
vi.mock("#app/scan/index", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/scan/index")>()),
  readGitFilesAtRef: (_cwd: string, ref: string, paths: string[]) =>
    new Map(
      paths.map((path) => {
        const out = vi.mocked($)("git", ["show", `${ref}:${path}`]);
        return [path, typeof out === "string" ? out : null] as const;
      }),
    ),
}));

vi.mock("#app/mcp/guardrails", () => ({
  assertUnderPrCap: vi.fn(),
  assertUnderOpenPrCaps: vi.fn(async () => undefined),
  assertNotAlreadyProposed: vi.fn(async () => undefined),
  assertHeadPushedThisRun: vi.fn(),
  enforceRequiredPrLabels: vi.fn(async () => []),
  assertRefactorEquivalence: vi.fn(),
  assertRemediationVerified: vi.fn(),
  assertChangeValidatedAndProven: vi.fn(),
  assertNoFormattingChurn: vi.fn(),
  recordRemediationPrOpened: vi.fn(),
  planDeferred: vi.fn(() => false),
  // the selection-reason append reads these; the mode constants must be the
  // real strings so a toolState.selectedMode comparison behaves as in prod.
  REFACTOR_MODE: "Refactor",
  REMEDIATE_AND_REFACTOR_MODE: "RemediateAndRefactor",
  runMode: (ctx: { toolState: { selectedMode?: string }; payload?: { mode?: string } }) =>
    ctx.toolState.selectedMode ?? ctx.payload?.mode,
  runStartSha: vi.fn(() => null),
  changedFilesSinceRunStart: vi.fn(() => []),
}));

vi.mock("#app/utils/github/patchWorkflowRunFields", () => ({
  patchWorkflowRunFields: vi.fn(async () => undefined),
}));

const shellMock = vi.mocked($);

describe("pickBaseBranch (deterministic base: declared → start → default → main → master → main)", () => {
  it("an explicit declaration always wins", () => {
    expect(
      pickBaseBranch({
        declared: "release",
        startBranch: "develop",
        defaultBranch: "main",
        mainExists: true,
        masterExists: true,
      }),
    ).toBe("release");
  });

  it("uses the branch the run started on before the repository default", () => {
    expect(
      pickBaseBranch({
        startBranch: "develop",
        defaultBranch: "main",
        mainExists: true,
        masterExists: true,
      }),
    ).toBe("develop");
  });

  it("uses the repository default branch when nothing is declared", () => {
    expect(
      pickBaseBranch({
        defaultBranch: "master",
        mainExists: true,
        masterExists: true,
      }),
    ).toBe("master");
  });

  it("prefers main when neither a declaration nor a default branch is known", () => {
    expect(pickBaseBranch({ mainExists: true, masterExists: true })).toBe("main");
  });

  it("falls back to master when main does not exist", () => {
    expect(pickBaseBranch({ mainExists: false, masterExists: true })).toBe("master");
  });

  it("ultimately defaults to main", () => {
    expect(pickBaseBranch({ mainExists: false, masterExists: false })).toBe("main");
  });
});

describe("resolveBaseBranch (ctx wiring; git not probed when a declaration or default exists)", () => {
  const ctx = (over: {
    baseBranch?: string;
    defaultBranch?: string;
    initialHead?: ToolState["initialHead"];
  }): ToolContext =>
    ({
      payload: { baseBranch: over.baseBranch },
      repo: { data: { default_branch: over.defaultBranch } },
      toolState: { initialHead: over.initialHead },
    }) as unknown as ToolContext;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("prefers the explicit base_branch override", () => {
    expect(resolveBaseBranch(ctx({ baseBranch: "release", defaultBranch: "main" }))).toBe(
      "release",
    );
    expect(shellMock).not.toHaveBeenCalled();
  });

  it("trims the override", () => {
    expect(resolveBaseBranch(ctx({ baseBranch: "  release  ", defaultBranch: "main" }))).toBe(
      "release",
    );
  });

  it("uses the repository default branch when no override is set", () => {
    expect(resolveBaseBranch(ctx({ defaultBranch: "master" }))).toBe("master");
    expect(shellMock).not.toHaveBeenCalled();
  });

  it("targets the branch the run was dispatched on once HEAD has left it", () => {
    shellMock.mockReturnValueOnce("arkwarden/refactor-1");
    const run = ctx({ defaultBranch: "main", initialHead: { kind: "branch", name: "develop" } });
    expect(resolveBaseBranch(run)).toBe("develop");
  });

  it("never targets the branch HEAD is still on", () => {
    shellMock.mockReturnValueOnce("develop");
    const run = ctx({ defaultBranch: "main", initialHead: { kind: "branch", name: "develop" } });
    expect(resolveBaseBranch(run)).toBe("main");
  });

  it("falls back to the default branch for a run that started detached", () => {
    const run = ctx({ defaultBranch: "main", initialHead: { kind: "detached", sha: "abc123" } });
    expect(resolveBaseBranch(run)).toBe("main");
    expect(shellMock).not.toHaveBeenCalled();
  });

  it("does not consult the start branch when base_branch is set", () => {
    const run = ctx({ baseBranch: "release", initialHead: { kind: "branch", name: "develop" } });
    expect(resolveBaseBranch(run)).toBe("release");
    expect(shellMock).not.toHaveBeenCalled();
  });

  it("probes git only in the last-resort case and finds main on the remote ref", () => {
    shellMock.mockImplementation((_cmd, args) => {
      const argList = args as string[];
      if (argList.includes("refs/remotes/origin/main")) return "ok";
      throw new Error("ref absent");
    });
    expect(resolveBaseBranch(ctx({}))).toBe("main");
  });

  it("falls back to a local master ref when no main exists anywhere", () => {
    shellMock.mockImplementation((_cmd, args) => {
      const argList = args as string[];
      if (argList.includes("refs/heads/master")) return "ok";
      throw new Error("ref absent");
    });
    expect(resolveBaseBranch(ctx({}))).toBe("master");
  });

  it("defaults to main when neither branch resolves", () => {
    shellMock.mockImplementation(() => {
      throw new Error("ref absent");
    });
    expect(resolveBaseBranch(ctx({}))).toBe("main");
  });
});

// ── the octokit-backed tools ─────────────────────────────────────────────────

type ToolResultShape = {
  content: [{ type: "text"; text: string }];
  isError?: boolean;
};

async function runTool(t: { execute?: unknown }, params: unknown): Promise<ToolResultShape> {
  const exec = t.execute as (p: unknown, c: unknown) => Promise<ToolResultShape>;
  return exec(params, {});
}

function makeOctokit() {
  return {
    rest: {
      pulls: {
        update: vi.fn(async (_p: unknown) => ({
          data: { number: 12, html_url: "https://gh/pr/12" },
        })),
        create: vi.fn(async (_p: unknown) => ({
          data: {
            id: 7001,
            number: 12,
            node_id: "PR_NODE",
            html_url: "https://gh/pr/12",
            title: "fix: encrypt bucket",
            head: { ref: "feature-branch", sha: "headsha1" },
            base: { ref: "main" },
          },
        })),
        requestReviewers: vi.fn(async (_p: unknown) => ({})),
        get: vi.fn(async (_p: unknown) => ({
          data: { state: "open", head: { sha: "importsha" } },
        })),
      },
    },
  };
}

function makeToolCtx(overrides?: {
  toolState?: Partial<ToolState>;
  triggerer?: string;
  baseBranch?: string;
  push?: "disabled" | "restricted" | "enabled";
  eventIssueNumber?: number;
}): {
  ctx: ToolContext;
  octokit: ReturnType<typeof makeOctokit>;
  toolState: ToolState;
} {
  const octokit = makeOctokit();
  const toolState = {
    createdTargets: new Set<number>(),
    // a write tool is refused before any mode is chosen; "Build" is the plain unguarded mode
    selectedMode: "Build",
    ...overrides?.toolState,
  } as ToolState;
  const event =
    overrides?.eventIssueNumber === undefined
      ? { trigger: "unknown" }
      : {
          trigger: "pull_request_opened",
          is_pr: true,
          issue_number: overrides.eventIssueNumber,
        };
  const ctx = {
    octokit,
    repo: { owner: "octo", name: "repo", data: { default_branch: "main" } },
    payload: {
      triggerer: overrides?.triggerer,
      baseBranch: overrides?.baseBranch,
      push: overrides?.push,
      event,
    },
    toolState,
  } as unknown as ToolContext;
  return { ctx, octokit, toolState };
}

describe("appendSelectionReasons (the 'reason stated in the PR' promise, enforced)", () => {
  const REASON = "./modules/bucket declares 3 of the cluster's 3 resource type(s). Only candidate.";
  const REASONS = { "./modules/bucket": REASON };

  it("appends the adopted module's reason when the body lacks it", () => {
    const out = appendSelectionReasons("## What changed\nstuff\n", ["./modules/bucket"], REASONS);
    expect(out).toContain("### Module selection");
    expect(out).toContain(REASON);
  });

  it("leaves the body alone when the reason is already stated, even reflowed", () => {
    const reflowed = `## What changed\n${REASON.replace(". Only", ".\nOnly")}\n`;
    expect(appendSelectionReasons(reflowed, ["./modules/bucket"], REASONS)).toBe(reflowed);
  });

  it("appends nothing for a module the detector never ranked", () => {
    const body = "## What changed\n";
    expect(appendSelectionReasons(body, ["./modules/other"], REASONS)).toBe(body);
    expect(appendSelectionReasons(body, [], REASONS)).toBe(body);
  });

  it("states one reason once, even when two files adopt the same module", () => {
    const out = appendSelectionReasons("body", ["./modules/bucket", "./modules/bucket"], REASONS);
    expect(out.split(REASON)).toHaveLength(2);
  });
});

describe("CreatePullRequestTool — selection reason appended for a refactor adoption", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("appends the recorded reason when the pushed diff adopts a ranked module", async () => {
    const src = "./modules/bucket";
    const reason = `${src} declares 1 of the cluster's 1 resource type(s). Only candidate.`;
    const { ctx, octokit } = makeToolCtx({
      toolState: {
        selectedMode: "Refactor",
        scanSession: { extractionSelectionReasons: { [src]: reason } },
      } as Partial<ToolState>,
    });
    vi.mocked(runStartSha).mockReturnValue("basesha");
    vi.mocked(changedFilesSinceRunStart).mockReturnValue(["main.tf"]);
    shellMock.mockImplementation((_cmd, args) => {
      const a = (args ?? []) as string[];
      if (a[0] === "show" && a[1]?.startsWith("HEAD:"))
        return `module "data" { source = "${src}" }`;
      if (a[0] === "show") return ""; // the base ref had no module call
      return "feature-branch";
    });

    await runTool(CreatePullRequestTool(ctx), {
      title: "refactor(tf): extract bucket",
      body: "## What changed\nadopted the module\n",
    });

    const sent = octokit.rest.pulls.create.mock.calls[0]?.[0] as { body: string };
    expect(sent.body).toContain("### Module selection");
    expect(sent.body).toContain(reason);
  });

  it("outside refactor modes the body is untouched", async () => {
    const { ctx, octokit } = makeToolCtx({
      toolState: {
        selectedMode: "Remediate",
        scanSession: { extractionSelectionReasons: { x: "y" } },
      } as Partial<ToolState>,
    });
    await runTool(CreatePullRequestTool(ctx), { title: "t", body: "plain" });
    const sent = octokit.rest.pulls.create.mock.calls[0]?.[0] as { body: string };
    expect(sent.body).not.toContain("### Module selection");
  });
});

describe("UpdatePullRequestBodyTool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("updates the PR body with a fresh footer and marks wasUpdated", async () => {
    const { ctx, octokit, toolState } = makeToolCtx();
    const result = await runTool(UpdatePullRequestBodyTool(ctx), {
      pull_number: 12,
      body: "new description",
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("success: true");
    expect(octokit.rest.pulls.update).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "octo", repo: "repo", pull_number: 12 }),
    );
    const sent = octokit.rest.pulls.update.mock.calls[0]?.[0] as {
      body: string;
    };
    expect(sent.body).toContain("new description");
    expect(sent.body).toContain(ARKWARDEN_DIVIDER);
    expect(toolState.wasUpdated).toBe(true);
  });

  it.each([
    "!<!-- arkwarden:concerns=a -->[x](https://example.test/p)",
    "!<!-<!-- arkwarden:concerns=a -->- arkwarden:concerns=b -->[x](https://example.test/p)",
    '<<!-- arkwarden:concerns=a -->img src="https://example.test/q">',
  ])("posts no remote image joined by removing a concern marker: %s", async (body) => {
    const { ctx, octokit } = makeToolCtx();
    await runTool(UpdatePullRequestBodyTool(ctx), { pull_number: 12, body });

    const sent = octokit.rest.pulls.update.mock.calls[0]?.[0] as { body: string };
    expect(sent.body).not.toMatch(/(?<!\\)!\[x\]\(/);
    expect(sent.body).not.toContain("<img");
  });

  it("strips a stale footer before appending a fresh one", async () => {
    const { ctx, octokit } = makeToolCtx();
    await runTool(UpdatePullRequestBodyTool(ctx), {
      pull_number: 12,
      body: `body text\n\n${ARKWARDEN_DIVIDER}\n<sup>stale</sup>`,
    });

    const sent = octokit.rest.pulls.update.mock.calls[0]?.[0] as {
      body: string;
    };
    expect(sent.body.startsWith("body text")).toBe(true);
    expect(sent.body).not.toContain("stale");
    expect(sent.body.indexOf(ARKWARDEN_DIVIDER)).toBe(sent.body.lastIndexOf(ARKWARDEN_DIVIDER));
  });

  it("repairs a double-escaped body (no real newlines) before sending", async () => {
    const { ctx, octokit } = makeToolCtx();
    await runTool(UpdatePullRequestBodyTool(ctx), {
      pull_number: 12,
      body: "line1\\nline2",
    });

    const sent = octokit.rest.pulls.update.mock.calls[0]?.[0] as {
      body: string;
    };
    expect(sent.body).toContain("line1\nline2");
    expect(sent.body).not.toContain("line1\\nline2");
  });

  it("propagates API failures as tool errors", async () => {
    const { ctx, octokit } = makeToolCtx();
    octokit.rest.pulls.update.mockRejectedValueOnce(new Error("API down"));
    const result = await runTool(UpdatePullRequestBodyTool(ctx), {
      pull_number: 12,
      body: "b",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("API down");
  });
});

describe("CreatePullRequestTool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    shellMock.mockReturnValue("feature-branch");
  });

  it("creates the PR from the current branch against the resolved base", async () => {
    const { ctx, octokit } = makeToolCtx();
    const result = await runTool(CreatePullRequestTool(ctx), {
      title: "t",
      body: "b",
    });

    expect(result.isError).toBeUndefined();
    expect(assertUnderPrCap).toHaveBeenCalledWith(ctx);
    expect(assertUnderOpenPrCaps).toHaveBeenCalledWith(ctx);
    expect(octokit.rest.pulls.create).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "octo",
        repo: "repo",
        head: "feature-branch",
        base: "main",
        draft: false,
      }),
    );
    expect(patchWorkflowRunFields).toHaveBeenCalledWith(ctx, {
      prNodeId: "PR_NODE",
    });
    expect(recordRemediationPrOpened).toHaveBeenCalledWith(ctx);
    // the labels the run's evidence requires are put on by the engine, on the PR just opened
    expect(enforceRequiredPrLabels).toHaveBeenCalledWith(ctx, 12);
    const text = result.content[0].text;
    expect(text).toContain("success: true");
    expect(text).toContain("number: 12");
    expect(text).toContain("head: feature-branch");
    expect(text).toContain("base: main");
  });

  it("opens nothing when an open PR already proposes the change", async () => {
    vi.mocked(changedFilesSinceRunStart).mockReturnValue(["env/dev/main.tf"]);
    vi.mocked(assertNotAlreadyProposed).mockRejectedValueOnce(
      new Error("PR blocked (open PR guardrail): #96 is already open"),
    );
    const { ctx, octokit } = makeToolCtx();
    const result = await runTool(CreatePullRequestTool(ctx), { title: "t", body: "b" });

    expect(assertNotAlreadyProposed).toHaveBeenCalledWith(ctx, {
      branch: "feature-branch",
      base: "main",
      changed: ["env/dev/main.tf"],
    });
    expect(result.isError).toBe(true);
    expect(octokit.rest.pulls.create).not.toHaveBeenCalled();
    expect(recordRemediationPrOpened).not.toHaveBeenCalled();
  });

  it("opens nothing for a head this run did not push", async () => {
    vi.mocked(assertHeadPushedThisRun).mockImplementationOnce(() => {
      throw new Error("PR blocked (pushed-head guardrail): 'feature-branch' at bee1f94");
    });
    // the guard must see HEAD's commit, not the branch name
    shellMock.mockImplementation((_cmd: string, args: string[]) =>
      args.includes("--abbrev-ref") ? "feature-branch" : "bee1f94\n",
    );
    const { ctx, octokit } = makeToolCtx();
    const result = await runTool(CreatePullRequestTool(ctx), { title: "t", body: "b" });

    expect(assertHeadPushedThisRun).toHaveBeenCalledWith(ctx, "feature-branch", "bee1f94");
    expect(result.isError).toBe(true);
    expect(octokit.rest.pulls.create).not.toHaveBeenCalled();
  });

  it("refuses once the run has selected a read-only mode", async () => {
    const { ctx, octokit } = makeToolCtx({
      toolState: { selectedMode: "TerraformCodeReview" },
    });
    const result = await runTool(CreatePullRequestTool(ctx), { title: "t", body: "b" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      "create_pull_request is blocked in TerraformCodeReview mode",
    );
    expect(octokit.rest.pulls.create).not.toHaveBeenCalled();
  });

  it("opens nothing when the equivalence proof no longer describes the pushed tree", async () => {
    const { ctx, octokit } = makeToolCtx({ toolState: { selectedMode: "Refactor" } });
    vi.mocked(assertRefactorEquivalence).mockImplementationOnce(() => {
      throw new Error("push blocked (refactor equivalence guardrail): the tree changed");
    });
    const result = await runTool(CreatePullRequestTool(ctx), { title: "t", body: "b" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/refactor equivalence guardrail/);
    expect(octokit.rest.pulls.create).not.toHaveBeenCalled();
  });

  it("tells the remediation gate the branch the pull request is opened from", async () => {
    const { ctx } = makeToolCtx({ toolState: { selectedMode: "Remediate" } });
    await runTool(CreatePullRequestTool(ctx), { title: "t", body: "b" });
    const head = vi.mocked(assertRemediationVerified).mock.calls.at(-1)?.[1];
    expect(head?.()).toBe("feature-branch");
  });

  it("opens nothing for a fix whose re-scan has not cleared the pushed tree", async () => {
    const { ctx, octokit } = makeToolCtx({ toolState: { selectedMode: "Remediate" } });
    vi.mocked(assertRemediationVerified).mockImplementationOnce(() => {
      throw new Error("PR blocked (remediation verification guardrail): never ran verify");
    });
    const result = await runTool(CreatePullRequestTool(ctx), { title: "t", body: "b" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/remediation verification guardrail/);
    expect(octokit.rest.pulls.create).not.toHaveBeenCalled();
  });

  it("opens nothing for a change whose terraform_validate has not passed on the pushed tree", async () => {
    const { ctx, octokit } = makeToolCtx({ toolState: { selectedMode: "UpdateDependencies" } });
    vi.mocked(assertChangeValidatedAndProven).mockImplementationOnce(() => {
      throw new Error("PR blocked (change verification guardrail): never ran terraform_validate");
    });
    const result = await runTool(CreatePullRequestTool(ctx), { title: "t", body: "b" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/change verification guardrail/);
    expect(octokit.rest.pulls.create).not.toHaveBeenCalled();
  });

  it("honors an explicit base and the draft flag", async () => {
    const { ctx, octokit } = makeToolCtx();
    await runTool(CreatePullRequestTool(ctx), {
      title: "t",
      body: "b",
      base: "release",
      draft: true,
    });

    expect(octokit.rest.pulls.create).toHaveBeenCalledWith(
      expect.objectContaining({ base: "release", draft: true }),
    );
  });

  it("opens as a draft when the plan was deferred, even if the model asked for a ready PR", async () => {
    vi.mocked(planDeferred).mockReturnValueOnce(true);
    const { ctx, octokit } = makeToolCtx();
    const result = await runTool(CreatePullRequestTool(ctx), {
      title: "t",
      body: "b",
      draft: false,
    });
    expect(octokit.rest.pulls.create).toHaveBeenCalledWith(
      expect.objectContaining({ draft: true }),
    );
    expect(result.content[0].text).toContain("draft: true");
  });

  it("tells the reader why a deferred-plan pull request is a draft and what makes it ready", async () => {
    vi.mocked(planDeferred).mockReturnValueOnce(true);
    const { ctx, octokit } = makeToolCtx();
    await runTool(CreatePullRequestTool(ctx), { title: "t", body: "the agent's body" });
    const [created] = vi.mocked(octokit.rest.pulls.create).mock.calls[0] as [{ body: string }];
    const { body } = created;
    expect(body.startsWith(DRAFT_NOTICE_MARKER)).toBe(true);
    expect(body).toMatch(/draft on purpose/);
    expect(body).toMatch(/Ready for review/);
    expect(body).toContain("the agent's body");
  });

  it("adds no draft notice to a pull request a plan covers", async () => {
    const { ctx, octokit } = makeToolCtx();
    await runTool(CreatePullRequestTool(ctx), { title: "t", body: "the agent's body" });
    const [created] = vi.mocked(octokit.rest.pulls.create).mock.calls[0] as [{ body: string }];
    const { body } = created;
    expect(body).not.toContain(DRAFT_NOTICE_MARKER);
  });

  it("records where each pull request opened, for the pull-requests output", async () => {
    const { ctx } = makeToolCtx();
    await runTool(CreatePullRequestTool(ctx), { title: "t", body: "b" });
    expect(ctx.toolState.createdPullRequestHeads?.get(12)).toEqual({
      headRef: "feature-branch",
      headSha: "headsha1",
      nodeId: "PR_NODE",
    });
  });

  it("refuses a base the model names when the operator pinned base_branch", async () => {
    const { ctx, octokit } = makeToolCtx({ baseBranch: "main" });
    const result = await runTool(CreatePullRequestTool(ctx), {
      title: "t",
      body: "b",
      base: "release",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/pins the base branch to 'main'/);
    expect(octokit.rest.pulls.create).not.toHaveBeenCalled();
  });

  it("accepts the pinned base spelled out, and uses the pin when base is omitted", async () => {
    const { ctx, octokit } = makeToolCtx({ baseBranch: "develop" });
    await runTool(CreatePullRequestTool(ctx), { title: "t", body: "b", base: "develop" });
    await runTool(CreatePullRequestTool(ctx), { title: "t", body: "b" });
    expect(octokit.rest.pulls.create).toHaveBeenCalledTimes(2);
    for (const call of octokit.rest.pulls.create.mock.calls) {
      expect((call[0] as { base: string }).base).toBe("develop");
    }
  });

  it("requests a review from the triggering user (best-effort)", async () => {
    const { ctx, octokit } = makeToolCtx({ triggerer: "octocat" });
    await runTool(CreatePullRequestTool(ctx), { title: "t", body: "b" });

    expect(octokit.rest.pulls.requestReviewers).toHaveBeenCalledWith(
      expect.objectContaining({ pull_number: 12, reviewers: ["octocat"] }),
    );
  });

  it("swallows a failed review request and still succeeds", async () => {
    const { ctx, octokit } = makeToolCtx({ triggerer: "octocat" });
    octokit.rest.pulls.requestReviewers.mockRejectedValueOnce(new Error("cannot review own PR"));
    const result = await runTool(CreatePullRequestTool(ctx), {
      title: "t",
      body: "b",
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("success: true");
  });

  it("skips the reviewer request without a triggerer", async () => {
    const { ctx, octokit } = makeToolCtx();
    await runTool(CreatePullRequestTool(ctx), { title: "t", body: "b" });

    expect(octokit.rest.pulls.requestReviewers).not.toHaveBeenCalled();
  });

  it("skips the workflow-run patch when the PR has no node_id", async () => {
    const { ctx, octokit } = makeToolCtx();
    octokit.rest.pulls.create.mockResolvedValueOnce({
      data: {
        id: 7001,
        number: 12,
        node_id: "",
        html_url: "https://gh/pr/12",
        title: "t",
        head: { ref: "feature-branch", sha: "x" },
        base: { ref: "main" },
      },
    });
    const result = await runTool(CreatePullRequestTool(ctx), {
      title: "t",
      body: "b",
    });

    expect(result.isError).toBeUndefined();
    expect(patchWorkflowRunFields).not.toHaveBeenCalled();
  });

  it("stops at the remediation PR cap before touching git or GitHub", async () => {
    vi.mocked(assertUnderPrCap).mockImplementationOnce(() => {
      throw new Error("max_prs reached (3)");
    });
    const { ctx, octokit } = makeToolCtx();
    const result = await runTool(CreatePullRequestTool(ctx), {
      title: "t",
      body: "b",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("max_prs reached");
    expect(octokit.rest.pulls.create).not.toHaveBeenCalled();
    expect(recordRemediationPrOpened).not.toHaveBeenCalled();
  });

  it("is blocked under push: disabled (read-only access)", async () => {
    const { ctx, octokit } = makeToolCtx({ push: "disabled" });
    const result = await runTool(CreatePullRequestTool(ctx), {
      title: "t",
      body: "b",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/read-only access/);
    expect(assertUnderPrCap).not.toHaveBeenCalled();
    expect(octokit.rest.pulls.create).not.toHaveBeenCalled();
  });
});

describe("REST write-tool scope binding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    shellMock.mockReturnValue("feature-branch");
  });

  it("update_pull_request_body refuses a PR outside the run's scope", async () => {
    const { ctx, octokit } = makeToolCtx({ eventIssueNumber: 5 });
    const result = await runTool(UpdatePullRequestBodyTool(ctx), {
      pull_number: 6,
      body: "b",
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/scoped to #5; refusing to update the body of #6/);
    expect(octokit.rest.pulls.update).not.toHaveBeenCalled();
  });

  it("update_pull_request_body allows the run's scoped PR", async () => {
    const { ctx, octokit } = makeToolCtx({ eventIssueNumber: 12 });
    const result = await runTool(UpdatePullRequestBodyTool(ctx), {
      pull_number: 12,
      body: "b",
    });

    expect(result.isError).toBeUndefined();
    expect(octokit.rest.pulls.update).toHaveBeenCalled();
  });

  it("update_pull_request_body allows a PR the run just created", async () => {
    const { ctx, octokit } = makeToolCtx({ eventIssueNumber: 5 });
    // the run opens PR #12 (create records it as owned)…
    await runTool(CreatePullRequestTool(ctx), { title: "t", body: "b" });
    // …so editing #12's body is now in scope even though the trigger was #5.
    const result = await runTool(UpdatePullRequestBodyTool(ctx), {
      pull_number: 12,
      body: "updated",
    });

    expect(result.isError).toBeUndefined();
    expect(octokit.rest.pulls.update).toHaveBeenCalledWith(
      expect.objectContaining({ pull_number: 12 }),
    );
  });
});

/**
 * Redaction on the PUBLIC artifact.
 *
 * `redact.test.ts` proves the matcher works; nothing proved this tool calls it.
 * A PR body and title are durable, world-readable, and written from agent output
 * that quotes a repository we do not trust — so this asserts the payload that
 * actually reaches the GitHub API, not the helper in isolation.
 */
describe("pull-request tools — secrets never reach the API payload (LLM02)", () => {
  const TOKEN = "ghs_0123456789abcdefABCDEF";

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("scrubs a secret out of the PR body on create", async () => {
    const { ctx, octokit } = makeToolCtx();
    await runTool(CreatePullRequestTool(ctx), {
      title: "fix: rotate credentials",
      body: `the old value was ${TOKEN}`,
    });

    const sent = octokit.rest.pulls.create.mock.calls[0]?.[0] as {
      body: string;
      title: string;
    };
    expect(sent.body).not.toContain(TOKEN);
    expect(sent.body).toContain("ghs_***");
  });

  it("scrubs the TITLE too — it is echoed in notifications and the PR list", async () => {
    const { ctx, octokit } = makeToolCtx();
    await runTool(CreatePullRequestTool(ctx), {
      title: `remove ${TOKEN} from config`,
      body: "b",
    });

    const sent = octokit.rest.pulls.create.mock.calls[0]?.[0] as { title: string };
    expect(sent.title).not.toContain(TOKEN);
    expect(sent.title).toContain("ghs_***");
  });

  it("scrubs a secret on body UPDATE, not only on create", async () => {
    const { ctx, octokit } = makeToolCtx();
    await runTool(UpdatePullRequestBodyTool(ctx), {
      pull_number: 12,
      body: `see ${TOKEN}`,
    });

    const sent = octokit.rest.pulls.update.mock.calls[0]?.[0] as { body: string };
    expect(sent.body).not.toContain(TOKEN);
  });

  it("scrubs an opaque value under a sensitive key, which has no token shape", async () => {
    const { ctx, octokit } = makeToolCtx();
    await runTool(UpdatePullRequestBodyTool(ctx), {
      pull_number: 12,
      body: 'found in the env: {"AWS_SECRET_ACCESS_KEY":"nothing-shaped-about-this"}',
    });

    const sent = octokit.rest.pulls.update.mock.calls[0]?.[0] as { body: string };
    expect(sent.body).not.toContain("nothing-shaped-about-this");
    expect(sent.body).toContain('"AWS_SECRET_ACCESS_KEY":"***"');
  });
});

describe("CreatePullRequestTool — an ArkWarden Import hand-off", () => {
  const handoff = { branch: "arkwarden/import-1", pr: 42, stage: "tidy" as const };

  beforeEach(() => {
    vi.clearAllMocks();
    shellMock.mockReturnValue("arkwarden/refactor-tidy");
    vi.mocked(runStartSha).mockReturnValue("importsha");
  });

  it("refuses a base other than the import branch", async () => {
    const { ctx, octokit } = makeToolCtx({ baseBranch: handoff.branch });
    (ctx.payload as { importHandoff?: typeof handoff }).importHandoff = handoff;
    const result = await runTool(CreatePullRequestTool(ctx), {
      title: "t",
      body: "b",
      base: "main",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/against arkwarden\/import-1 only/);
    expect(octokit.rest.pulls.create).not.toHaveBeenCalled();
  });

  it("refuses when the import branch moved since the run started", async () => {
    const { ctx, octokit } = makeToolCtx({ baseBranch: handoff.branch });
    (ctx.payload as { importHandoff?: typeof handoff }).importHandoff = handoff;
    vi.mocked(runStartSha).mockReturnValue("oldsha");
    const result = await runTool(CreatePullRequestTool(ctx), { title: "t", body: "b" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/changed since this run started/);
    expect(octokit.rest.pulls.create).not.toHaveBeenCalled();
  });

  it("opens the PR with the import branch as its base and links the import PR", async () => {
    const { ctx, octokit } = makeToolCtx({ baseBranch: handoff.branch });
    (ctx.payload as { importHandoff?: typeof handoff }).importHandoff = handoff;

    await runTool(CreatePullRequestTool(ctx), {
      title: "refactor(tf): tidy",
      body: "## What changed\n",
    });

    const sent = octokit.rest.pulls.create.mock.calls[0]?.[0] as { base: string; body: string };
    expect(sent.base).toBe("arkwarden/import-1");
    expect(sent.body).toContain("Stacked on #42");
    expect(sent.body).toContain("## What changed");
    expect(assertNotAlreadyProposed).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ base: "arkwarden/import-1" }),
    );
  });

  it("does not link twice when the agent already named the import PR", async () => {
    const { ctx, octokit } = makeToolCtx({ baseBranch: handoff.branch });
    (ctx.payload as { importHandoff?: typeof handoff }).importHandoff = handoff;

    await runTool(CreatePullRequestTool(ctx), { title: "t", body: "Stacked on #42 already." });

    const sent = octokit.rest.pulls.create.mock.calls[0]?.[0] as { body: string };
    expect(sent.body.match(/#42/g)).toHaveLength(1);
  });

  it("an ordinary run's PR is untouched: default base, no link", async () => {
    const { ctx, octokit } = makeToolCtx();
    await runTool(CreatePullRequestTool(ctx), { title: "t", body: "plain" });
    const sent = octokit.rest.pulls.create.mock.calls[0]?.[0] as { base: string; body: string };
    expect(sent.base).toBe("main");
    expect(sent.body).not.toContain("Stacked on");
  });
});

describe("pull-request tools — the concern marker is the engine's", () => {
  const GROUPS = [
    { id: "g1", branch: "feature-branch", concern_ids: ["bbb222", "aaa111"] },
    { id: "batch-1", branch: "remediate/batch-1", concern_ids: ["ccc333", "aaa111", "ddd444"] },
  ];
  const remediating = (mode = "Remediate") =>
    makeToolCtx({
      toolState: {
        selectedMode: mode,
        scanSession: { remediationGroups: GROUPS },
      } as Partial<ToolState>,
    });
  const createdBody = (octokit: ReturnType<typeof makeOctokit>) => {
    const sent = octokit.rest.pulls.create.mock.calls[0]?.[0] as { body: string };
    return sent.body;
  };
  const updatedBody = (octokit: ReturnType<typeof makeOctokit>) => {
    const sent = octokit.rest.pulls.update.mock.calls[0]?.[0] as { body: string };
    return sent.body;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    shellMock.mockReturnValue("feature-branch");
  });

  it("ends a remediation PR's body with its group's ids, after the footer", async () => {
    const { ctx, octokit } = remediating();
    await runTool(CreatePullRequestTool(ctx), { title: "t", body: "fix" });
    const body = createdBody(octokit);
    expect(body.endsWith("\n<!-- arkwarden:concerns=aaa111,bbb222 -->")).toBe(true);
    expect(body.indexOf(ARKWARDEN_DIVIDER)).toBeLessThan(body.indexOf("arkwarden:concerns"));
  });

  it("replaces a marker the model wrote with the authoritative one", async () => {
    const { ctx, octokit } = remediating();
    await runTool(CreatePullRequestTool(ctx), {
      title: "t",
      body: "fix\n<!-- arkwarden:concerns=ffffff -->\nmore",
    });
    const body = createdBody(octokit);
    expect(body).not.toContain("ffffff");
    expect(body.match(/arkwarden:concerns/g)).toHaveLength(1);
    expect(body).toContain("<!-- arkwarden:concerns=aaa111,bbb222 -->");
  });

  it("a batch PR carries the union of its groups' ids", async () => {
    shellMock.mockReturnValue("remediate/batch-1");
    const { ctx, octokit } = remediating();
    await runTool(CreatePullRequestTool(ctx), { title: "t", body: "fix" });
    expect(createdBody(octokit)).toContain("<!-- arkwarden:concerns=aaa111,ccc333,ddd444 -->");
  });

  it("the combined verb's remediate-refactor branch resolves to its group", async () => {
    shellMock.mockReturnValue("remediate-refactor/batch-1");
    const { ctx, octokit } = remediating("RemediateAndRefactor");
    await runTool(CreatePullRequestTool(ctx), { title: "t", body: "fix" });
    expect(createdBody(octokit)).toContain("<!-- arkwarden:concerns=aaa111,ccc333,ddd444 -->");
  });

  it("writes no marker for a branch no scan tied to a group, and drops a forged one", async () => {
    shellMock.mockReturnValue("some/other-branch");
    const { ctx, octokit } = remediating();
    await runTool(CreatePullRequestTool(ctx), {
      title: "t",
      body: "fix <!-- arkwarden:concerns=ffffff -->",
    });
    expect(createdBody(octokit)).not.toContain("arkwarden:concerns");
  });

  it("an update of a PR this run opened keeps its group's marker", async () => {
    const { ctx, octokit, toolState } = remediating();
    toolState.createdTargets?.add(12);
    toolState.createdPullRequestHeads = new Map([
      [12, { headRef: "feature-branch", headSha: "s" }],
    ]);
    await runTool(UpdatePullRequestBodyTool(ctx), {
      pull_number: 12,
      body: "edited <!-- arkwarden:concerns=ffffff -->",
    });
    expect(octokit.rest.pulls.get).not.toHaveBeenCalled();
    const body = updatedBody(octokit);
    expect(body).not.toContain("ffffff");
    expect(body.endsWith("<!-- arkwarden:concerns=aaa111,bbb222 -->")).toBe(true);
  });

  it("an update of a PR the run did not open carries over the marker its body has", async () => {
    const { ctx, octokit } = makeToolCtx({ eventIssueNumber: 12 });
    octokit.rest.pulls.get.mockResolvedValueOnce({
      data: {
        state: "open",
        head: { sha: "s", ref: "remediate/abc" },
        body: `old\n\n${ARKWARDEN_DIVIDER}\n<sup>x</sup>\n<!-- arkwarden:concerns=0a1b2c3d4e5f -->`,
      },
    } as never);
    await runTool(UpdatePullRequestBodyTool(ctx), {
      pull_number: 12,
      body: "new text <!-- arkwarden:concerns=ffffff -->",
    });
    const body = updatedBody(octokit);
    expect(body).toContain("new text");
    expect(body).not.toContain("ffffff");
    expect(body.endsWith("<!-- arkwarden:concerns=0a1b2c3d4e5f -->")).toBe(true);
  });
});
