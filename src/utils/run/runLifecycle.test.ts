/**
 * `runLifecycle` — everything that happens after a run's outcome is decided.
 *
 * The governing rule for this whole module is that NOTHING here may change the
 * outcome. Every step runs after success or failure has already been
 * determined, so a throw would convert a finished run into a crashed one and
 * discard the work. That rule is expressed as a dozen scattered `.catch()` and
 * `try {} catch {}` blocks, and it was entirely unverified — the kind of
 * invariant that quietly stops holding when a step is added.
 *
 * The other thing pinned here is the stranded-progress-comment matrix (#868).
 * Its four inputs decide whether a user is left staring at an abandoned
 * "Leaping into action" comment, or — worse — whether the comment
 * `handleAgentResult` is about to salvage the answer into gets deleted out from
 * under it. Each combination is asserted rather than described.
 */

import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "@actions/core";
import { writeHarnessFile } from "@arkwarden/sandbox/seal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DispatchRecorder } from "#app/agents/dispatchMetrics";
import type { AgentResult } from "#app/agents/shared";
import { SARIF_FILE } from "#app/brand";
import type { FindingDetails } from "#app/host/visibility";
import { deleteProgressComment } from "#app/mcp/comment";
import { requiredControlViolations } from "#app/mcp/crosswalk";
import type { ToolContext } from "#app/mcp/server";
import { buildSarifReport, evaluateGate } from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import { log, writeSummary } from "#app/utils/cli";
import { reportToCloud } from "#app/utils/cloud/cloudReport";
import { publishSignedEvidence } from "#app/utils/evidence/publishEvidence";
import { buildFindingAnnotations } from "#app/utils/github/annotations";
import { reportErrorToComment } from "#app/utils/github/errorReport";
import { persistSummary } from "#app/utils/github/prSummary";
import { postReviewCleanup } from "#app/utils/github/reviewCleanup";
import { decideFindingDetails } from "#app/utils/run/findingDetails";
import { renderRunError } from "#app/utils/run/runErrorRenderer";
import {
  finalizeSuccessRun,
  finalizeWithoutAgent,
  inconclusiveGateFailure,
  persistRunArtifacts,
  writeRunErrorOutputs,
} from "#app/utils/run/runLifecycle";

const cloudNotice = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock("#app/utils/cloud/runContext", () => ({ cloudScopeNotice: () => cloudNotice.value }));
vi.mock("#app/utils/github/reviewCleanup", () => ({ postReviewCleanup: vi.fn(async () => {}) }));
vi.mock("#app/utils/github/prSummary", () => ({ persistSummary: vi.fn(async () => {}) }));
vi.mock("#app/mcp/comment", () => ({ deleteProgressComment: vi.fn(async () => {}) }));
vi.mock("#app/utils/github/errorReport", () => ({ reportErrorToComment: vi.fn(async () => {}) }));
vi.mock("#app/utils/evidence/publishEvidence", () => ({
  publishSignedEvidence: vi.fn(async () => {}),
}));
vi.mock("#app/utils/cloud/cloudReport", () => ({ reportToCloud: vi.fn(async () => {}) }));
vi.mock("#app/utils/run/runErrorRenderer", () => ({
  renderRunError: vi.fn(() => ({ comment: "RENDERED-COMMENT", summary: "RENDERED-SUMMARY" })),
}));
vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() },
  writeSummary: vi.fn(async () => {}),
  formatUsageSummary: vi.fn(() => ""),
}));
vi.mock("#app/scan/index", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/scan/index")>()),
  evaluateGate: vi.fn(() => ({ newConcerns: [], gating: [], pass: true, hasBaseline: false })),
  buildSarifReport: vi.fn(() => ({ version: "2.1.0", runs: [] })),
}));
vi.mock("#app/mcp/crosswalk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#app/mcp/crosswalk")>()),
  requiredControlViolations: vi.fn(() => []),
  packControlsForConcern: vi.fn(() => []),
}));
vi.mock("#app/utils/github/annotations", () => ({ buildFindingAnnotations: vi.fn(() => []) }));
vi.mock("@arkwarden/sandbox/seal", () => ({ writeHarnessFile: vi.fn() }));
vi.mock("@actions/core", () => ({
  setOutput: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  notice: vi.fn(),
  info: vi.fn(),
}));

const REPO = { owner: "acme", name: "infra" };

function makeToolState(overrides: Partial<ToolState> = {}): ToolState {
  return {
    prepushFailureCount: 0,
    backgroundProcesses: new Map(),
    hadProgressComment: false,
    usageEntries: [],
    dispatchMetrics: new DispatchRecorder(),
    // a private repository's run unless a test says otherwise (`details`)
    findingDetails: "all",
    ...overrides,
  } as ToolState;
}

function makeCtx(toolState: ToolState, requiredControls: string[] = []) {
  return { toolState, payload: { requiredControls } } as unknown as ToolContext;
}

function finalizeInput(
  state: Partial<ToolState> = {},
  result: Partial<AgentResult> = {},
  requiredControls: string[] = [],
) {
  const toolState = makeToolState(state);
  return {
    toolContext: makeCtx(toolState, requiredControls),
    toolState,
    result: { success: true, ...result } as AgentResult,
    repo: REPO,
  };
}

/** A concern shaped enough for the findings-output path. */
function concern(id: string, extra: Record<string, unknown> = {}) {
  return { id, severity: "high", title: id, ...extra } as never;
}

/** The single joined string handed to writeSummary. */
function summaryText(): string {
  const call = vi.mocked(writeSummary).mock.calls[0];
  if (!call) throw new Error("expected writeSummary to have been called");
  return call[0] as string;
}

function outputValue(name: string): string | undefined {
  const call = vi.mocked(core.setOutput).mock.calls.find(([key]) => key === name);
  return call?.[1] as string | undefined;
}

beforeEach(() => {
  vi.mocked(renderRunError).mockReturnValue({
    comment: "RENDERED-COMMENT",
    summary: "RENDERED-SUMMARY",
  } as never);
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("persistRunArtifacts", () => {
  it("runs review cleanup, then persists the PR summary", async () => {
    await persistRunArtifacts(makeCtx(makeToolState()));
    expect(postReviewCleanup).toHaveBeenCalledTimes(1);
    expect(persistSummary).toHaveBeenCalledTimes(1);
  });

  it("still persists the artifacts when review cleanup throws", async () => {
    // Shared by the success AND catch paths — losing the agent's edited summary
    // because marking the review in Cloud failed would be a poor trade.
    vi.mocked(postReviewCleanup).mockRejectedValueOnce(new Error("HTTP 500"));
    await expect(persistRunArtifacts(makeCtx(makeToolState()))).resolves.toBeUndefined();
    expect(persistSummary).toHaveBeenCalledTimes(1);
  });
});

describe("the finalisation budget", () => {
  // the job's own limit is at +100 s; an optional step needs OPTIONAL_STEP_MIN_LEFT_MS of it
  const NOW = Date.parse("2026-12-08T12:00:00Z");
  const withEnd = (secondsLeft: number) => makeToolState({ jobEndsAtMs: NOW + secondsLeft * 1000 });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("still persists the PR summary once too little of the budget is left", async () => {
    await persistRunArtifacts(makeCtx(withEnd(10)));
    expect(persistSummary).toHaveBeenCalledTimes(1);
  });

  it("skips marking the review in Cloud once too little of the budget is left", async () => {
    await persistRunArtifacts(makeCtx(withEnd(10)));
    expect(postReviewCleanup).not.toHaveBeenCalled();
  });

  it("marks the review in Cloud while the budget has room", async () => {
    await persistRunArtifacts(makeCtx(withEnd(100)));
    expect(postReviewCleanup).toHaveBeenCalledTimes(1);
  });

  it("skips the Cloud report and the signed evidence, but still writes the summary and outputs", async () => {
    const input = finalizeInput({
      jobEndsAtMs: NOW + 10_000,
      output: "42",
      lastProgressBody: "body",
    });
    await finalizeSuccessRun({ ...input, cloudApiToken: "iw_tok" });
    expect(reportToCloud).not.toHaveBeenCalled();
    expect(publishSignedEvidence).not.toHaveBeenCalled();
    expect(writeSummary).toHaveBeenCalledTimes(1);
    expect(outputValue("result")).toBe("42");
  });

  it("runs every step when the job's end is not known", async () => {
    await finalizeSuccessRun({ ...finalizeInput({}), cloudApiToken: "iw_tok" });
    expect(reportToCloud).toHaveBeenCalledTimes(1);
    expect(publishSignedEvidence).toHaveBeenCalledTimes(1);
  });
});

describe("finalizeSuccessRun — harness-reported failure", () => {
  it("renders the failure and surfaces it in the progress comment", async () => {
    await finalizeSuccessRun(
      finalizeInput(
        { agentDiagnostic: "hang" as never },
        { success: false, error: "gate exhausted" },
      ),
    );
    expect(renderRunError).toHaveBeenCalledWith(
      expect.objectContaining({
        errorMessage: "gate exhausted",
        repo: REPO,
        agentDiagnostic: "hang",
      }),
    );
    expect(reportErrorToComment).toHaveBeenCalledWith(
      // createIfMissing is load-bearing for silent triggers, which have no
      // comment to update — without it a terminal failure lands only in the job
      // summary tab that most users never open.
      expect.objectContaining({ error: "RENDERED-COMMENT", createIfMissing: true }),
    );
  });

  it("posts the failure comment before the persistence steps", async () => {
    await finalizeSuccessRun(finalizeInput({}, { success: false, error: "gate exhausted" }));
    const reported = vi.mocked(reportErrorToComment).mock.invocationCallOrder[0] ?? Infinity;
    expect(reported).toBeLessThan(vi.mocked(persistSummary).mock.invocationCallOrder[0] ?? 0);
    expect(reported).toBeLessThan(vi.mocked(postReviewCleanup).mock.invocationCallOrder[0] ?? 0);
  });

  it("supplies a message when the harness failed without one", async () => {
    await finalizeSuccessRun(finalizeInput({}, { success: false, error: "" }));
    expect(renderRunError).toHaveBeenCalledWith(
      expect.objectContaining({ errorMessage: "agent run failed" }),
    );
  });

  it("puts the rendered failure at the TOP of the job summary", async () => {
    await finalizeSuccessRun(
      finalizeInput({ lastProgressBody: "partial work" }, { success: false, error: "x" }),
    );
    expect(summaryText().indexOf("RENDERED-SUMMARY")).toBeLessThan(
      summaryText().indexOf("partial work"),
    );
  });

  it("renders nothing on a successful run", async () => {
    await finalizeSuccessRun(finalizeInput({}, { success: true }));
    expect(renderRunError).not.toHaveBeenCalled();
    expect(reportErrorToComment).not.toHaveBeenCalled();
  });

  it("does not throw when the failure report cannot be posted", async () => {
    vi.mocked(reportErrorToComment).mockRejectedValueOnce(new Error("HTTP 403"));
    await expect(
      finalizeSuccessRun(finalizeInput({}, { success: false, error: "x" })),
    ).resolves.toBeUndefined();
  });
});

describe("finalizeSuccessRun — the stranded progress comment (#868)", () => {
  const COMMENT = { id: 1 } as never;

  it("deletes an abandoned checklist (a write landed, but it was never finalized)", async () => {
    await finalizeSuccessRun(
      finalizeInput({ progressComment: COMMENT, wasUpdated: true, finalSummaryWritten: false }),
    );
    expect(deleteProgressComment).toHaveBeenCalledTimes(1);
  });

  it("deletes the redundant comment when the answer was posted as its own comment", async () => {
    // Otherwise the run leaves two comments saying the same thing, and only the
    // standalone one notifies subscribers.
    await finalizeSuccessRun(
      finalizeInput({
        progressComment: COMMENT,
        wasUpdated: true,
        finalSummaryWritten: true,
        answerCommentPosted: true,
      }),
    );
    expect(deleteProgressComment).toHaveBeenCalledTimes(1);
  });

  it("KEEPS a properly finalized comment — that is the run's actual output", async () => {
    await finalizeSuccessRun(
      finalizeInput({
        progressComment: COMMENT,
        wasUpdated: true,
        finalSummaryWritten: true,
        answerCommentPosted: false,
      }),
    );
    expect(deleteProgressComment).not.toHaveBeenCalled();
  });

  it("KEEPS the comment when no write landed — handleAgentResult salvages into it", async () => {
    // The #868 regression exactly: deleting here strands the user with a
    // vanished comment and an error report that no-ops into nothing.
    await finalizeSuccessRun(
      finalizeInput({ progressComment: COMMENT, wasUpdated: false, finalSummaryWritten: false }),
    );
    expect(deleteProgressComment).not.toHaveBeenCalled();
  });

  it("KEEPS the comment on a failed run (the failure was just written into it)", async () => {
    await finalizeSuccessRun(
      finalizeInput(
        { progressComment: COMMENT, wasUpdated: true, finalSummaryWritten: false },
        { success: false, error: "x" },
      ),
    );
    expect(deleteProgressComment).not.toHaveBeenCalled();
  });

  it("does nothing when there is no progress comment at all", async () => {
    await finalizeSuccessRun(finalizeInput({ wasUpdated: true }));
    expect(deleteProgressComment).not.toHaveBeenCalled();
  });

  it("continues when the deletion fails", async () => {
    vi.mocked(deleteProgressComment).mockRejectedValueOnce(new Error("HTTP 404"));
    await expect(
      finalizeSuccessRun(finalizeInput({ progressComment: COMMENT, wasUpdated: true })),
    ).resolves.toBeUndefined();
    // and the rest of the waterfall still ran
    expect(reportToCloud).toHaveBeenCalledTimes(1);
  });
});

describe("finalizeSuccessRun — job summary and outputs", () => {
  it("prefers the finalized progress body over the agent's raw output", async () => {
    await finalizeSuccessRun(finalizeInput({ lastProgressBody: "finalized" }, { output: "raw" }));
    expect(summaryText()).toContain("finalized");
    expect(summaryText()).not.toContain("raw");
  });

  it("falls back to the agent's output when nothing was finalized", async () => {
    await finalizeSuccessRun(finalizeInput({}, { output: "raw" }));
    expect(summaryText()).toContain("raw");
  });

  it("writes no summary at all when there is nothing to say", async () => {
    // An empty summary tab is better than a blank section pretending to be one.
    await finalizeSuccessRun(finalizeInput({}, { output: "" }));
    expect(writeSummary).not.toHaveBeenCalled();
  });

  it("does not let a summary-write failure escape and clobber the comment", async () => {
    // Throwing past this point hits main()'s outer catch, which would overwrite
    // the progress comment we just wrote.
    vi.mocked(writeSummary).mockRejectedValueOnce(new Error("summary too large"));
    await expect(
      finalizeSuccessRun(finalizeInput({}, { output: "body" })),
    ).resolves.toBeUndefined();
    expect(reportToCloud).toHaveBeenCalledTimes(1);
  });

  it("emits the structured output marker base64-encoded", async () => {
    await finalizeSuccessRun(finalizeInput({ output: "structured" }));
    expect(core.setOutput).toHaveBeenCalledWith("result", "structured");
    // straight to core.info: the log sink would neutralise a leading `::`
    expect(core.info).toHaveBeenCalledWith(
      `::arkwarden-output::${Buffer.from("structured").toString("base64")}`,
    );
  });

  it("emits no marker when the run produced no structured output", async () => {
    await finalizeSuccessRun(finalizeInput({}));
    expect(outputValue("result")).toBeUndefined();
  });

  it("reports to Cloud with the org token, and survives that failing", async () => {
    vi.mocked(reportToCloud).mockRejectedValueOnce(new Error("HTTP 502"));
    await expect(
      finalizeSuccessRun({ ...finalizeInput({}), cloudApiToken: "iw_tok" }),
    ).resolves.toBeUndefined();
    expect(reportToCloud).toHaveBeenCalledWith(
      expect.objectContaining({ repo: REPO, apiToken: "iw_tok" }),
    );
  });
});

describe("finalizeSuccessRun — findings outputs", () => {
  /** State with a completed gate scan of `concerns`. */
  function scanned(concerns: unknown[], session: Record<string, unknown> = {}) {
    return { scanSession: { gateConcerns: concerns, ...session } } as Partial<ToolState>;
  }

  it("sets NO findings outputs when no scan ran this run", async () => {
    // "not scanned" and "scanned clean" must stay distinguishable to a gate.
    await finalizeSuccessRun(finalizeInput({}));
    expect(outputValue("findings-count")).toBeUndefined();
    expect(outputValue("findings-gate")).toBeUndefined();
  });

  it("ignores the agent's own scan: its threshold and tree are the agent's choice", async () => {
    // The agent scanned at `critical` and saw nothing; the gate scan saw a high.
    // Gating on the agent's set would pass a PR another run of the same tree fails.
    vi.mocked(evaluateGate).mockImplementationOnce((active) => ({
      newConcerns: active,
      gating: active,
      pass: active.length === 0,
      hasBaseline: false,
    }));
    const state = { scanSession: { lastScanConcerns: [], gateConcerns: [concern("high-1")] } };
    await finalizeSuccessRun(finalizeInput(state as Partial<ToolState>));
    expect(outputValue("findings-count")).toBe("1");
    expect(outputValue("findings-gate")).toBe("fail");
  });

  it("sets no outputs from an agent scan alone", async () => {
    const state = { scanSession: { lastScanConcerns: [concern("a")] } };
    await finalizeSuccessRun(finalizeInput(state as Partial<ToolState>));
    expect(outputValue("findings-gate")).toBeUndefined();
  });

  it("reports 0 and still writes a SARIF for a clean scan", async () => {
    await finalizeSuccessRun(finalizeInput(scanned([])));
    expect(outputValue("findings-count")).toBe("0");
    expect(outputValue("findings-gate")).toBe("pass");
    expect(writeHarnessFile).toHaveBeenCalledTimes(1);
  });

  it("writes the SARIF through the contained no-follow helper, rooted at the workspace", async () => {
    await finalizeSuccessRun(finalizeInput(scanned([concern("a")])));
    const [path, , mode, root] = vi.mocked(writeHarnessFile).mock.calls[0] ?? [];
    expect(mode).toBe(0o644);
    expect(typeof root).toBe("string");
    expect(String(path).startsWith(String(root))).toBe(true);
    expect(String(path)).toMatch(/\.sarif$/);
  });

  it("excludes suppressed concerns from the count", async () => {
    await finalizeSuccessRun(
      finalizeInput(scanned([concern("a"), concern("b", { suppression: { reason: "waived" } })])),
    );
    expect(outputValue("findings-count")).toBe("1");
  });

  it("fails the gate on a required-control violation of ANY severity", async () => {
    // The compliance crosswalk binds to the gate here: severity alone does not
    // decide it once an operator marks a control required.
    vi.mocked(evaluateGate).mockReturnValueOnce({
      newConcerns: [],
      gating: [],
      pass: true,
      hasBaseline: true,
    } as never);
    vi.mocked(requiredControlViolations).mockReturnValueOnce([concern("low-sev")] as never);
    await finalizeSuccessRun(finalizeInput(scanned([concern("low-sev")]), {}, ["A.5.1"]));
    expect(outputValue("findings-gate")).toBe("fail");
    expect(outputValue("findings-required-count")).toBe("1");
  });

  it("emits inconclusive, not pass, when the scan could not look at everything", async () => {
    // A scanner that never ran found nothing because it never looked.
    await finalizeSuccessRun(
      finalizeInput(
        scanned([], { gateCoverage: { gaps: ["trivy did not run: trivy not installed"] } }),
      ),
    );
    expect(outputValue("findings-count")).toBe("0");
    expect(outputValue("findings-gate")).toBe("inconclusive");
  });

  it("emits inconclusive, not pass, when the org's Cloud policy never arrived", async () => {
    // the required controls were judged as an empty list: a pass would vouch for nothing
    const input = finalizeInput(scanned([], { policyRules: null }));
    await finalizeSuccessRun(input);
    expect(outputValue("findings-gate")).toBe("inconclusive");
    expect(inconclusiveGateFailure(input.toolState, true)).toContain("Cloud policy");
  });

  it("still emits pass when the org's Cloud policy was applied, even with no rules", async () => {
    await finalizeSuccessRun(finalizeInput(scanned([], { policyRules: [] })));
    expect(outputValue("findings-gate")).toBe("pass");
  });

  it("keeps a fail a fail when the org's Cloud policy never arrived", async () => {
    vi.mocked(evaluateGate).mockReturnValueOnce({
      newConcerns: [],
      gating: [],
      pass: false,
      hasBaseline: false,
    } as never);
    await finalizeSuccessRun(finalizeInput(scanned([concern("a")], { policyRules: null })));
    expect(outputValue("findings-gate")).toBe("fail");
  });

  it("keeps the concerns the gate counted as new for the report of a run on a branch", async () => {
    const found = concern("a");
    vi.mocked(evaluateGate).mockReturnValueOnce({
      newConcerns: [found],
      gating: [],
      pass: true,
      hasBaseline: true,
    } as never);
    const state = scanned([found, concern("b")]);
    await finalizeSuccessRun(finalizeInput(state));
    expect(
      (state.scanSession as { gateNewConcerns?: unknown } | undefined)?.gateNewConcerns,
    ).toEqual([found]);
  });

  it("keeps a fail a fail when the scan also had gaps", async () => {
    vi.mocked(evaluateGate).mockReturnValueOnce({
      newConcerns: [concern("a")],
      gating: [concern("a")],
      pass: false,
      hasBaseline: false,
    } as never);
    await finalizeSuccessRun(
      finalizeInput(scanned([concern("a")], { gateCoverage: { gaps: ["checkov did not run"] } })),
    );
    expect(outputValue("findings-gate")).toBe("fail");
  });

  it("passes the gate only when BOTH the severity gate and required controls are clean", async () => {
    await finalizeSuccessRun(finalizeInput(scanned([concern("a")])));
    expect(outputValue("findings-gate")).toBe("pass");
  });

  it("evaluates the gate against the baseline resolved with the gate scan", async () => {
    // not re-read at end of run: by then the agent may have changed the tree.
    const keys = new Set(["k1"]);
    await finalizeSuccessRun(finalizeInput(scanned([concern("a")], { gateBaseline: { keys } })));
    expect(evaluateGate).toHaveBeenCalledWith(
      expect.any(Array),
      keys,
      undefined,
      expect.any(Function),
    );
  });

  it("looks a finding up by the lineage key the gate scan made for it, which names its resource", async () => {
    // a v2 baseline keys on rule, file and enclosing resource: the bare per-file key matches none of them
    const found = concern("a") as unknown as { id: string };
    const gateLineage = new Map([[found.id, "lineage-with-resource"]]);
    await finalizeSuccessRun(
      finalizeInput(scanned([found], { gateBaseline: { keys: new Set(["k1"]) }, gateLineage })),
    );
    const lineageOf = vi.mocked(evaluateGate).mock.calls[0]?.[3];
    expect(lineageOf?.(found as never)).toBe("lineage-with-resource");
  });

  it("judges a reviewed PR on the findings it introduced, not the baseline", async () => {
    const old = concern("pre-existing");
    const added = concern("introduced");
    const gateDelta = {
      baseSha: "b".repeat(40),
      headSha: "h".repeat(40),
      introduced: [{ concern: added, address: "aws_s3_bucket.new" }],
      resolved: [],
      unchanged: [{ concern: old, address: "aws_s3_bucket.old" }],
    };
    await finalizeSuccessRun(
      finalizeInput(
        scanned([old, added], { gateDelta, gateBaseline: { keys: new Set(["k1"]) } }),
        {},
        ["A.5.1"],
      ),
    );
    expect(evaluateGate).toHaveBeenCalledWith([added], null);
    expect(requiredControlViolations).toHaveBeenCalledWith([added], ["A.5.1"]);
    // the count still describes the whole tree; only the verdict narrows
    expect(outputValue("findings-count")).toBe("2");
  });

  it("gates with no baseline (every finding new) when none was resolved", async () => {
    await finalizeSuccessRun(finalizeInput(scanned([concern("a")])));
    expect(evaluateGate).toHaveBeenCalledWith(
      expect.any(Array),
      null,
      undefined,
      expect.any(Function),
    );
  });

  it("points findings-sarif-path at the GATE's SARIF even when the agent emitted one", async () => {
    // the agent's file reflects its own threshold and possibly-edited tree.
    await finalizeSuccessRun(
      finalizeInput(scanned([concern("a")], { emittedSarifPath: "/w/custom.sarif" })),
    );
    expect(writeHarnessFile).toHaveBeenCalledTimes(1);
    expect(outputValue("findings-sarif-path")).not.toBe("/w/custom.sarif");
    expect(outputValue("findings-sarif-path")).toMatch(/\.sarif$/);
  });

  it("annotates gating findings as errors and the rest as warnings", async () => {
    vi.mocked(buildFindingAnnotations).mockReturnValueOnce([
      { level: "error", message: "must fix", title: "t", file: "main.tf", startLine: 3 },
      { level: "warning", message: "consider", title: "t2", file: "main.tf", startLine: 9 },
    ] as never);
    await finalizeSuccessRun(finalizeInput(scanned([concern("a")])));
    expect(core.error).toHaveBeenCalledWith(
      "must fix",
      expect.objectContaining({ file: "main.tf" }),
    );
    expect(core.warning).toHaveBeenCalledWith(
      "consider",
      expect.objectContaining({ startLine: 9 }),
    );
  });

  it("survives a SARIF write failure without flipping the run, sets no output and warns", async () => {
    vi.mocked(writeHarnessFile).mockImplementation(() => {
      throw new Error("EACCES");
    });
    try {
      await expect(
        finalizeSuccessRun(finalizeInput(scanned([concern("a")]))),
      ).resolves.toBeUndefined();
    } finally {
      vi.mocked(writeHarnessFile).mockReset();
    }
    expect(reportToCloud).toHaveBeenCalledTimes(1);
    expect(outputValue("findings-sarif-path")).toBeUndefined();
    expect(vi.mocked(core.warning)).toHaveBeenCalledWith(
      expect.stringContaining("could not write the gate's SARIF"),
      expect.objectContaining({ title: "findings SARIF not written" }),
    );
  });

  describe("with a file or link planted at the SARIF path", () => {
    let workspace: string;
    let outside: string;

    beforeEach(async () => {
      workspace = mkdtempSync(join(tmpdir(), "arkwarden-gate-sarif-"));
      outside = mkdtempSync(join(tmpdir(), "arkwarden-gate-outside-"));
      vi.stubEnv("GITHUB_WORKSPACE", workspace);
      const actual =
        await vi.importActual<typeof import("@arkwarden/sandbox/seal")>("@arkwarden/sandbox/seal");
      vi.mocked(writeHarnessFile).mockImplementation(actual.writeHarnessFile);
    });

    afterEach(() => {
      vi.mocked(writeHarnessFile).mockReset();
      rmSync(workspace, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    });

    const sarif = () => join(workspace, SARIF_FILE);
    const gateContent = () => `${JSON.stringify({ version: "2.1.0", runs: [] }, null, 2)}\n`;

    it("replaces a planted link with the gate's own file and leaves its target alone", async () => {
      const victim = join(outside, "victim.txt");
      writeFileSync(victim, "keep me");
      symlinkSync(victim, sarif());

      await finalizeSuccessRun(finalizeInput(scanned([concern("a")])));

      expect(readFileSync(victim, "utf8")).toBe("keep me");
      expect(lstatSync(sarif()).isSymbolicLink()).toBe(false);
      expect(readFileSync(sarif(), "utf8")).toBe(gateContent());
      expect(outputValue("findings-sarif-path")).toBe(sarif());
    });

    it("replaces a dangling planted link without creating its target", async () => {
      const missing = join(outside, "not-yet.txt");
      symlinkSync(missing, sarif());

      await finalizeSuccessRun(finalizeInput(scanned([concern("a")])));

      expect(existsSync(missing)).toBe(false);
      expect(readFileSync(sarif(), "utf8")).toBe(gateContent());
      expect(outputValue("findings-sarif-path")).toBe(sarif());
    });

    it("replaces a stale agent-written file, hardlinked ones included, with the gate's", async () => {
      const shared = join(outside, "shared.txt");
      writeFileSync(shared, "agent sarif");
      linkSync(shared, sarif());

      await finalizeSuccessRun(finalizeInput(scanned([concern("a")])));

      expect(readFileSync(shared, "utf8")).toBe("agent sarif");
      expect(readFileSync(sarif(), "utf8")).toBe(gateContent());
      expect(outputValue("findings-sarif-path")).toBe(sarif());

      // and a plain stale file is simply rewritten
      writeFileSync(sarif(), "stale agent sarif");
      await finalizeSuccessRun(finalizeInput(scanned([concern("a")])));
      expect(readFileSync(sarif(), "utf8")).toBe(gateContent());
    });

    it("sets no output and warns when the path cannot be made the gate's", async () => {
      // a directory at the path: not unlinkable, not a file the harness can write
      mkdirSync(join(sarif(), "sub"), { recursive: true });

      await finalizeSuccessRun(finalizeInput(scanned([concern("a")])));

      expect(outputValue("findings-sarif-path")).toBeUndefined();
      expect(vi.mocked(core.warning)).toHaveBeenCalledWith(
        expect.stringContaining("could not write the gate's SARIF"),
        expect.objectContaining({ title: "findings SARIF not written" }),
      );
    });
  });

  it("survives the gate evaluator throwing", async () => {
    vi.mocked(evaluateGate).mockImplementationOnce(() => {
      throw new Error("corrupt baseline file");
    });
    await expect(
      finalizeSuccessRun(finalizeInput(scanned([concern("a")]))),
    ).resolves.toBeUndefined();
  });

  it("builds the safety-net SARIF from ALL concerns, suppressed ones included", async () => {
    // The SARIF is the audit artifact; a waived finding still happened.
    const all = [concern("a"), concern("b", { suppression: { reason: "waived" } })];
    await finalizeSuccessRun(finalizeInput(scanned(all)));
    // no lineage or ledger captured with this gate scan, so no options either
    expect(buildSarifReport).toHaveBeenCalledWith(all, {});
  });
});

describe("a tidy run whose workflow installs no scanner", () => {
  const NOT_INSTALLED = [
    "trivy did not run: trivy not installed",
    "checkov did not run: checkov not installed",
  ];

  function run(
    payload: Record<string, unknown> = {},
    session: Record<string, unknown> = {},
    gaps = NOT_INSTALLED,
  ) {
    const scanSession = { gateConcerns: [], gateCoverage: { gaps }, ...session };
    const input = finalizeInput({ scanSession } as Partial<ToolState>);
    Object.assign(input.toolContext.payload, { mode: "Refactor", ...payload });
    return input;
  }

  function warned(): boolean {
    return (
      vi.mocked(core.warning).mock.calls.some(([m]) => String(m).includes("Not verified")) &&
      vi.mocked(log.warning).mock.calls.some(([m]) => String(m).includes("Not verified"))
    );
  }

  it("states once that the security checks did not run, without a warning, and never passes the gate", async () => {
    const input = run();
    await finalizeSuccessRun(input);
    expect(core.notice).toHaveBeenCalledTimes(1);
    expect(vi.mocked(core.notice).mock.calls[0]?.[0]).toContain(
      "their security checks did not run",
    );
    expect(core.warning).not.toHaveBeenCalled();
    expect(log.warning).not.toHaveBeenCalled();
    // the verdict, and what the Cloud report and block_on_inconclusive read, are unchanged
    expect(outputValue("findings-gate")).toBe("inconclusive");
    expect(input.toolState.scanSession?.gateVerdict).toBeUndefined();
    expect(input.toolState.scanSession?.gateInconclusive).toEqual(NOT_INSTALLED);
    expect(inconclusiveGateFailure(input.toolState, true)).toContain("trivy not installed");
  });

  it("does the same when the agent fails", async () => {
    await writeRunErrorOutputs({
      rendered: { comment: "c", summary: "s" } as never,
      toolState: run().toolState,
      presentation: { mode: "Refactor" },
    });
    expect(core.notice).toHaveBeenCalledTimes(1);
    expect(warned()).toBe(false);
    expect(outputValue("findings-gate")).toBe("inconclusive");
  });

  it("still warns when the run depends on the scan, or the scan was set up and is incomplete", async () => {
    const cases: Record<string, ReturnType<typeof run>> = {
      "a mode that fixes findings": run({ mode: "Remediate" }),
      "one scanner installed": run({}, {}, NOT_INSTALLED.slice(0, 1)),
      "another gap": run({}, {}, [...NOT_INSTALLED, "terraform-validate did not run: timed out"]),
      "the Cloud policy missing": run({}, { policyRules: null }),
      block_on_inconclusive: run({ blockOnInconclusive: true }),
      "a required control": run({ requiredControls: ["A.5.1"] }),
      "a third-party module asked for": run({ refactorSource: "third-party" }),
      "a third-party module adopted": run({}, { refactorProposedUnproven: true }),
      "a change accepted on its plan": run({}, { refactorReviewedPlan: true }),
    };
    for (const [name, input] of Object.entries(cases)) {
      vi.clearAllMocks();
      await finalizeSuccessRun(input);
      expect(warned(), name).toBe(true);
      expect(core.notice, name).not.toHaveBeenCalled();
      expect(outputValue("findings-gate"), name).toBe("inconclusive");
    }
  });
});

describe("show_findings — which findings a run annotates", () => {
  const BACKLOG = [concern("old-1"), concern("old-2", { severity: "low" })];
  const ANNOTATIONS = [
    { level: "error", message: "backlog error", title: "t", file: "main.tf", startLine: 3 },
    { level: "warning", message: "backlog warning", title: "t2", file: "main.tf", startLine: 9 },
  ];

  /** A finalize input with a gate scan of the backlog, run in `mode`. */
  function run(
    payload: { mode?: string; showFindings?: string },
    state: Record<string, unknown> = {},
  ) {
    const toolState = makeToolState({
      scanSession: { gateConcerns: BACKLOG },
      ...state,
    } as Partial<ToolState>);
    const toolContext = { toolState, payload: { requiredControls: [], ...payload } };
    return {
      toolContext: toolContext as unknown as ToolContext,
      toolState,
      result: { success: true } as AgentResult,
      repo: REPO,
    };
  }

  /** Every findings output the run set, by name, and the SARIF it wrote. */
  function findingsOutputs() {
    const outputs = vi
      .mocked(core.setOutput)
      .mock.calls.filter(([key]) => String(key).startsWith("findings-"));
    return { outputs, sarif: vi.mocked(writeHarnessFile).mock.calls.map(([, c]) => c) };
  }

  function annotated(): boolean {
    const messages = [...vi.mocked(core.error).mock.calls, ...vi.mocked(core.warning).mock.calls];
    return messages.some(([m]) => m === "backlog error" || m === "backlog warning");
  }

  beforeEach(() => {
    vi.mocked(buildFindingAnnotations).mockReturnValue(ANNOTATIONS as never);
    vi.mocked(evaluateGate).mockImplementation((active) => ({
      newConcerns: active,
      gating: active.slice(0, 1),
      pass: false,
      hasBaseline: false,
    }));
  });

  afterEach(() => {
    vi.mocked(buildFindingAnnotations).mockReset().mockReturnValue([]);
    vi.mocked(evaluateGate)
      .mockReset()
      .mockReturnValue({ newConcerns: [], gating: [], pass: true, hasBaseline: false });
  });

  const TIDY = ["Refactor", "UpdateDependencies", "ModernizeDeprecated", "CostOptimization"];

  it("a tidy mode adds no backlog annotations, and its outputs, gate and SARIF are today's", async () => {
    await finalizeSuccessRun(run({ mode: "Assess" }));
    const today = findingsOutputs();
    expect(annotated()).toBe(true);
    expect(today.outputs.map(([k]) => k)).toEqual([
      "findings-count",
      "findings-new-count",
      "findings-required-count",
      "findings-gate",
      "findings-sarif-path",
    ]);
    for (const mode of TIDY) {
      vi.clearAllMocks();
      await finalizeSuccessRun(run({ mode }));
      expect(annotated(), mode).toBe(false);
      expect(findingsOutputs(), mode).toEqual(today);
    }
  });

  it("reads the tidy mode the agent selected when no mode is pinned", async () => {
    await finalizeSuccessRun(run({}, { selectedMode: "Refactor" }));
    expect(annotated()).toBe(false);
    expect(outputValue("findings-gate")).toBe("fail");
  });

  it("still annotates in a tidy mode what a base comparison judged the change introduced", async () => {
    const introduced = concern("new-1");
    await finalizeSuccessRun(
      run(
        { mode: "Refactor" },
        {
          scanSession: {
            gateConcerns: BACKLOG,
            gateDelta: { introduced: [{ concern: introduced }] },
          },
        },
      ),
    );
    expect(buildFindingAnnotations).toHaveBeenCalledWith([introduced], expect.any(Set));
    expect(annotated()).toBe(true);
  });

  it("show_findings: always restores the backlog annotations in a tidy mode", async () => {
    for (const mode of TIDY) {
      vi.clearAllMocks();
      await finalizeSuccessRun(run({ mode, showFindings: "always" }));
      expect(annotated(), mode).toBe(true);
      expect(buildFindingAnnotations).toHaveBeenCalledWith(BACKLOG, expect.any(Set));
    }
  });

  it("show_findings: never adds no findings annotations in any mode, and changes no output", async () => {
    await finalizeSuccessRun(run({ mode: "Assess" }));
    const today = findingsOutputs();
    for (const mode of ["Assess", "TerraformCodeReview", "Remediate", "Refactor", undefined]) {
      vi.clearAllMocks();
      await finalizeSuccessRun(run({ ...(mode ? { mode } : {}), showFindings: "never" }));
      expect(annotated(), String(mode)).toBe(false);
      expect(findingsOutputs(), String(mode)).toEqual(today);
    }
  });

  it("show_findings: auto leaves every other mode as it was", async () => {
    for (const mode of ["Assess", "TerraformCodeReview", "Remediate", "RemediateAndRefactor"]) {
      vi.clearAllMocks();
      await finalizeSuccessRun(run({ mode, showFindings: "auto" }));
      expect(annotated(), mode).toBe(true);
      expect(buildFindingAnnotations).toHaveBeenCalledWith(BACKLOG, expect.any(Set));
    }
    vi.clearAllMocks();
    await finalizeSuccessRun(run({}));
    expect(annotated(), "an unpinned run that selected no mode").toBe(true);
  });

  it("on a public repository: never and a tidy mode's auto write no counted annotation either", async () => {
    const counted = () =>
      [...vi.mocked(core.error).mock.calls, ...vi.mocked(core.warning).mock.calls].some(([m]) =>
        String(m).includes("details: full"),
      );
    await finalizeSuccessRun(run({ mode: "Assess" }, { findingDetails: "introduced" }));
    const today = findingsOutputs();
    expect(counted(), "a public Assess run counts its findings").toBe(true);
    for (const payload of [
      { mode: "Assess", showFindings: "never" },
      { mode: "Refactor" },
      { mode: "Refactor", showFindings: "auto" },
    ]) {
      vi.clearAllMocks();
      await finalizeSuccessRun(run(payload, { findingDetails: "introduced" }));
      expect(counted(), JSON.stringify(payload)).toBe(false);
      expect(findingsOutputs(), JSON.stringify(payload)).toEqual(today);
    }
    vi.clearAllMocks();
    await finalizeSuccessRun(
      run({ mode: "Refactor", showFindings: "always" }, { findingDetails: "introduced" }),
    );
    expect(counted(), "always in a tidy mode").toBe(true);
  });

  it("applies on the catch path too", async () => {
    const { toolState } = run({});
    await writeRunErrorOutputs({
      rendered: { comment: "c", summary: "s" } as never,
      toolState,
      presentation: { mode: "Refactor" },
    });
    expect(annotated()).toBe(false);
    expect(outputValue("findings-gate")).toBe("fail");
  });

  it("applies to a run that finished without an agent", async () => {
    const { toolState } = run({});
    await finalizeWithoutAgent({
      toolState,
      requiredControls: [],
      summary: "scan only",
      presentation: { mode: "TerraformCodeReview", showFindings: "never" },
    });
    expect(annotated()).toBe(false);
    expect(outputValue("findings-gate")).toBe("fail");
  });
});

describe("finalizeSuccessRun — what a public repository's checks show (details)", () => {
  /** the findings the base comparison shows it introduced are named, the rest counted */
  const INTRODUCED_RUNS = [
    ["public", "public", "auto"],
    ["unknown", undefined, "auto"],
  ] as const;
  const COUNTED_RUNS = [
    ["private with details: counts", "private", "counts"],
    ["public with details: counts", "public", "counts"],
  ] as const;
  const NAMED_RUNS = [
    ["private", "private", "auto"],
    ["internal", "internal", "auto"],
    ["public with details: full", "public", "full"],
  ] as const;
  const VISIBILITIES = [...INTRODUCED_RUNS, ...COUNTED_RUNS, ...NAMED_RUNS];
  const NAMES = [
    "CKV_AWS_20",
    "modules/s3",
    "aws_s3_bucket.audit",
    "public reads",
    "policy/s3-sse-kms",
    "aws:kms",
  ];

  /** One run of a reviewed PR: a gating finding it introduced, a policy violation, a SARIF. */
  async function run(
    visibility: "public" | "private" | "internal" | undefined,
    details: FindingDetails,
    /** false: no base comparison, so every finding is the tree's (no delta) */
    compared = true,
  ) {
    vi.clearAllMocks();
    vi.mocked(evaluateGate).mockImplementation((active) => ({
      newConcerns: active,
      gating: active,
      pass: active.length === 0,
      hasBaseline: false,
    }));
    vi.mocked(buildFindingAnnotations).mockImplementation((judged) =>
      judged.map((c) => ({
        level: "error" as const,
        message: "bucket allows public reads",
        title: `ArkWarden: ${c.rule_id}`,
        file: "modules/s3/main.tf",
        startLine: 7,
      })),
    );
    const added = concern("c1", {
      rule_id: "CKV_AWS_20",
      location: { file: "modules/s3/main.tf", line: 7 },
    });
    const gateDelta = {
      baseSha: "b".repeat(40),
      headSha: "h".repeat(40),
      introduced: [{ concern: added, address: "aws_s3_bucket.audit" }],
      resolved: [],
      unchanged: [],
    };
    const policyGate = {
      verdict: "fail",
      violations: [
        {
          rule_id: "policy/s3-sse-kms",
          severity: "high",
          message: "S3 encryption must use aws:kms",
          resource: "aws_s3_bucket_server_side_encryption_configuration.b",
          reason: "sse_algorithm is AES256",
          file: "main.tf",
          line: 4,
        },
      ],
      inconclusive: [],
    };
    const input = finalizeInput({
      scanSession: { gateConcerns: [added], ...(compared ? { gateDelta } : {}), policyGate },
    } as never);
    decideFindingDetails(input.toolState, visibility, details);
    await finalizeSuccessRun(input);
    vi.mocked(evaluateGate).mockReset();
    vi.mocked(evaluateGate).mockImplementation(() => ({
      newConcerns: [],
      gating: [],
      pass: true,
      hasBaseline: false,
    }));
    const annotations = JSON.stringify([
      ...vi.mocked(core.error).mock.calls,
      ...vi.mocked(core.warning).mock.calls,
    ]);
    return {
      outputs: vi.mocked(core.setOutput).mock.calls.filter(([name]) => name !== "pull-requests"),
      sarif: vi.mocked(writeHarnessFile).mock.calls.map(([, content]) => content),
      sarifInput: vi.mocked(buildSarifReport).mock.calls,
      // the report is built from the tool state, which also holds the decision itself: drop it
      cloud: JSON.stringify(vi.mocked(reportToCloud).mock.calls, (key, value) =>
        key === "findingDetails" ? undefined : value,
      ),
      // a run with no base comparison and no other summary writes none
      summary: compared ? summaryText() : String(vi.mocked(writeSummary).mock.calls[0]?.[0] ?? ""),
      annotations,
    };
  }

  it("keeps the outputs, the gate, the SARIF and the Cloud report byte for byte across visibilities", async () => {
    const runs = [];
    for (const [, visibility, details] of VISIBILITIES) runs.push(await run(visibility, details));
    const [first, ...rest] = runs.map(({ outputs, sarif, sarifInput, cloud }) =>
      JSON.stringify({ outputs, sarif, sarifInput, cloud }),
    );
    for (const other of rest) expect(other).toBe(first);
    expect(runs[0]!.outputs).toContainEqual(["findings-gate", "fail"]);
    expect(runs[0]!.sarif).toHaveLength(1);
  });

  it.each(INTRODUCED_RUNS)(
    "a %s repository's annotations and scan delta name what the pull request introduced, and count the policy violations",
    async (_, visibility, details) => {
      const { annotations, summary } = await run(visibility, details);
      expect(annotations).toContain("modules/s3/main.tf");
      expect(annotations).toContain("ArkWarden: CKV_AWS_20");
      expect(summary).toContain("`aws_s3_bucket.audit`");
      // the policy gate judges the whole plan, not what the change introduced
      expect(annotations).toContain("1 policy violation");
      for (const named of ["policy/s3-sse-kms", "aws:kms"]) {
        expect(annotations).not.toContain(named);
      }
    },
  );

  it.each(INTRODUCED_RUNS)(
    "a %s repository with no base comparison counts every finding, none being known as introduced",
    async (_, visibility, details) => {
      const { annotations, summary } = await run(visibility, details, false);
      for (const named of NAMES) {
        expect(annotations).not.toContain(named);
        expect(summary).not.toContain(named);
      }
      expect(annotations).toContain("1 finding, 1 of them failing the gate");
      expect(annotations).toContain("details: full");
    },
  );

  it.each(COUNTED_RUNS)(
    "a %s repository's annotations and job summary count the findings and name none",
    async (_, visibility, details) => {
      const { annotations, summary } = await run(visibility, details);
      for (const text of [annotations, summary]) {
        for (const named of NAMES) {
          expect(text).not.toContain(named);
        }
        expect(text).toContain("details: full");
      }
      expect(annotations).toContain("1 finding, 1 of them failing the gate");
      expect(annotations).toContain("1 policy violation");
      expect(summary).toContain("| 1 | 0 | 0 | ❌ fail |");
    },
  );

  it.each(NAMED_RUNS)(
    "a %s repository's annotations and job summary name the findings",
    async (_, visibility, details) => {
      const { annotations, summary } = await run(visibility, details);
      expect(annotations).toContain("modules/s3/main.tf");
      expect(annotations).toContain("policy/s3-sse-kms");
      expect(summary).toContain("`aws_s3_bucket.audit`");
      expect(summary).not.toContain("details: full");
    },
  );
});

describe("finalizeSuccessRun — policy outputs", () => {
  const violation = {
    rule_id: "policy/s3-sse-kms",
    severity: "high",
    message: "S3 encryption must use aws:kms",
    resource: "aws_s3_bucket_server_side_encryption_configuration.b",
    reason: "sse_algorithm is AES256",
  };

  it("sets NO policy outputs when the run has no policy configured", async () => {
    await finalizeSuccessRun(finalizeInput({}));
    expect(outputValue("policy-gate")).toBeUndefined();
  });

  it("emits the engine's verdict and counts, and annotates located violations", async () => {
    const policyGate = {
      verdict: "fail",
      violations: [{ ...violation, file: "main.tf", line: 4 }, violation],
      inconclusive: [violation],
    };
    await finalizeSuccessRun(finalizeInput({ scanSession: { policyGate } } as never));
    expect(outputValue("policy-gate")).toBe("fail");
    expect(outputValue("policy-violations")).toBe("2");
    expect(outputValue("policy-inconclusive")).toBe("1");
    // only the violation with a location becomes an annotation.
    expect(core.error).toHaveBeenCalledTimes(1);
    expect(core.error).toHaveBeenCalledWith(
      expect.stringContaining("aws:kms"),
      expect.objectContaining({ file: "main.tf", startLine: 4 }),
    );
  });

  it("does not let the agent's own set_output stand in for the verdict", async () => {
    // PolicyGate used to have the model report PASS/FAIL through set_output.
    await finalizeSuccessRun(
      finalizeInput({
        output: JSON.stringify({ passed: true }),
        scanSession: { policyGate: { verdict: "fail", violations: [violation], inconclusive: [] } },
      } as never),
    );
    expect(outputValue("policy-gate")).toBe("fail");
  });
});

describe("writeRunErrorOutputs — the catch path", () => {
  const rendered = { comment: "ERR-COMMENT", summary: "ERR-SUMMARY" } as never;

  it("writes the error summary with the partial work the agent had done", async () => {
    await writeRunErrorOutputs({
      rendered,
      toolState: makeToolState({ lastProgressBody: "got this far" }),
    });
    expect(summaryText()).toContain("ERR-SUMMARY");
    expect(summaryText()).toContain("got this far");
  });

  it("mirrors the error to the progress comment, creating one if needed", async () => {
    await writeRunErrorOutputs({ rendered, toolState: makeToolState() });
    expect(reportErrorToComment).toHaveBeenCalledWith(
      expect.objectContaining({ error: "ERR-COMMENT", createIfMissing: true }),
    );
  });

  it("still posts the comment when the summary write fails", async () => {
    // Two independent surfaces: losing one must not cost the other.
    vi.mocked(writeSummary).mockRejectedValueOnce(new Error("summary too large"));
    await writeRunErrorOutputs({ rendered, toolState: makeToolState() });
    expect(reportErrorToComment).toHaveBeenCalledTimes(1);
  });

  it("emits the gate verdicts computed before the agent threw", async () => {
    const policyGate = { verdict: "fail", violations: [{ rule_id: "r" }], inconclusive: [] };
    const toolState = makeToolState({
      scanSession: { gateConcerns: [concern("a")], policyGate },
    } as never);
    vi.mocked(requiredControlViolations).mockReturnValueOnce([concern("a")]);
    await writeRunErrorOutputs({ rendered, toolState, requiredControls: ["A.5.1"] });
    expect(outputValue("policy-gate")).toBe("fail");
    expect(outputValue("policy-violations")).toBe("1");
    expect(outputValue("findings-gate")).toBe("fail");
    expect(requiredControlViolations).toHaveBeenCalledWith([concern("a")], ["A.5.1"]);
  });

  it("does not emit the gate outputs a second time after the success path did", async () => {
    const input = finalizeInput({
      scanSession: { policyGate: { verdict: "fail", violations: [], inconclusive: [] } },
    } as never);
    await finalizeSuccessRun(input);
    await writeRunErrorOutputs({ rendered, toolState: input.toolState });
    const calls = vi.mocked(core.setOutput).mock.calls.filter(([key]) => key === "policy-gate");
    expect(calls).toHaveLength(1);
  });

  it("never masks the original error when the comment post fails", async () => {
    // This runs inside main()'s catch; throwing here replaces the real cause
    // with a reporting error.
    vi.mocked(reportErrorToComment).mockRejectedValueOnce(new Error("HTTP 403"));
    await expect(
      writeRunErrorOutputs({ rendered, toolState: makeToolState() }),
    ).resolves.toBeUndefined();
  });
});

describe("finalizeWithoutAgent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cloudNotice.value = undefined;
  });

  it("says the org's Cloud policy was not applied under a scan-only summary", async () => {
    cloudNotice.value = "### Cloud policy was not applied\n\nrequired controls are unknown";
    await finalizeWithoutAgent({
      toolState: {} as ToolState,
      requiredControls: [],
      summary: "## Terraform review (scan only)\n\nNo findings.",
    });
    const text = summaryText();
    expect(text).toContain("No findings.");
    expect(text).toContain("Cloud policy was not applied");
  });

  it("reports a pass for a PR that changes no Terraform, so a required check can settle", async () => {
    await finalizeWithoutAgent({
      toolState: {} as ToolState,
      requiredControls: [],
      summary: "Not reviewed: no Terraform.",
      noTerraformChanged: true,
    });
    expect(outputValue("findings-gate")).toBe("pass");
    expect(outputValue("findings-new-count")).toBe("0");
  });

  it("leaves the gate unset for a skip that reviewed nothing, like a draft", async () => {
    await finalizeWithoutAgent({
      toolState: {} as ToolState,
      requiredControls: [],
      summary: "Not reviewed: draft.",
    });
    expect(outputValue("findings-gate")).toBeUndefined();
  });
});

describe("inconclusiveGateFailure — block_on_inconclusive", () => {
  const gaps = ["trivy did not run: trivy not installed", "checkov timed out"];
  const policyInconclusive = {
    verdict: "inconclusive",
    violations: [],
    inconclusive: [
      {
        rule_id: "policy/s3-sse-kms",
        severity: "high",
        message: "encryption",
        resource: "aws_s3_bucket.b",
        reason: "sse_algorithm is set by a variable and needs a plan",
      },
    ],
    repo: { skipped: "no plan JSON from the workflow in the workspace" },
  };

  /** Finalize a run whose gate scan had these results, then ask the question. */
  async function judged(scanSession: Record<string, unknown>, enabled: boolean) {
    const input = finalizeInput({ scanSession } as never);
    await finalizeSuccessRun(input);
    return inconclusiveGateFailure(input.toolState, enabled);
  }

  it("changes nothing when the input is off, even with an inconclusive gate", async () => {
    expect(await judged({ gateConcerns: [], gateCoverage: { gaps } }, false)).toBeUndefined();
    expect(outputValue("findings-gate")).toBe("inconclusive");
  });

  it("fails an inconclusive findings gate and names what did not run", async () => {
    const message = await judged({ gateConcerns: [], gateCoverage: { gaps } }, true);
    expect(message).toContain("findings-gate is Not verified");
    expect(message).toContain("trivy did not run: trivy not installed");
    expect(message).toContain("checkov timed out");
    expect(message).toContain("not a pass");
  });

  it("fails an inconclusive policy gate with the rule's reason and the skipped repo policy", async () => {
    const message = await judged({ policyGate: policyInconclusive }, true);
    expect(message).toContain("policy-gate is Not verified");
    expect(message).toContain("policy/s3-sse-kms on aws_s3_bucket.b");
    expect(message).toContain("needs a plan");
    expect(message).toContain("repo policy: no plan JSON");
    expect(message).not.toContain("findings-gate");
  });

  it("names both gates when both are inconclusive, and caps a long list", async () => {
    const many = Array.from({ length: 8 }, (_, i) => `scanner-${i} did not run`);
    const message = await judged(
      { gateConcerns: [], gateCoverage: { gaps: many }, policyGate: policyInconclusive },
      true,
    );
    expect(message).toContain("findings-gate is Not verified");
    expect(message).toContain("policy-gate is Not verified");
    expect(message).toContain("and 3 more");
    expect(message).not.toContain("scanner-7");
  });

  it("fails a findings scan that crashed, and sets findings-gate to inconclusive rather than unset", async () => {
    const crashed = { gateInconclusive: ["findings scan failed: scanner crashed"] };
    expect(await judged(crashed, false)).toBeUndefined();
    expect(outputValue("findings-gate")).toBe("inconclusive");
    vi.clearAllMocks();
    const message = await judged(crashed, true);
    expect(message).toContain("findings-gate is Not verified");
    expect(message).toContain("scanner crashed");
    expect(outputValue("findings-gate")).toBe("inconclusive");
  });

  it("fails a run whose Cloud policy never arrived, even when both gates pass", async () => {
    cloudNotice.value = "### Cloud policy was not applied";
    try {
      expect(await judged({ gateConcerns: [] }, false)).toBeUndefined();
      const message = await judged({ gateConcerns: [] }, true);
      expect(message).toContain("Cloud policy");
      expect(message).toContain("was not applied");
      expect(message).toContain("not a pass");
    } finally {
      cloudNotice.value = undefined;
    }
  });

  it("does not fail a pass, or a run where no gate ran", async () => {
    expect(await judged({ gateConcerns: [] }, true)).toBeUndefined();
    expect(outputValue("findings-gate")).toBe("pass");
    expect(
      await judged({ policyGate: { verdict: "pass", violations: [], inconclusive: [] } }, true),
    ).toBeUndefined();
    expect(await judged({}, true)).toBeUndefined();
  });

  it("leaves a failing gate as it is: the Action reports a fail and the workflow decides", async () => {
    vi.mocked(evaluateGate).mockReturnValueOnce({
      newConcerns: [concern("a")],
      gating: [concern("a")],
      pass: false,
      hasBaseline: false,
    } as never);
    // the findings gate failed; the policy gate beside it is only inconclusive.
    expect(
      await judged({ gateConcerns: [concern("a")], policyGate: policyInconclusive }, true),
    ).toBeUndefined();
    expect(outputValue("findings-gate")).toBe("fail");

    // and the other way round: a policy failure beside an inconclusive findings gate.
    vi.clearAllMocks();
    const policyFail = { verdict: "fail", violations: [{ rule_id: "r" }], inconclusive: [] };
    expect(
      await judged({ gateConcerns: [], gateCoverage: { gaps }, policyGate: policyFail }, true),
    ).toBeUndefined();
  });
});

describe("block_on_inconclusive and the inconclusive warnings on a public repository (details)", () => {
  // what the full message names, from the gates' own records
  const NAMED = [
    "policy/s3-sse-kms",
    "aws_s3_bucket.b",
    "sse_algorithm",
    "infra/main.tf:3",
    "AVD-AWS-0088",
  ];
  const policyInconclusive = {
    verdict: "inconclusive",
    violations: [],
    inconclusive: [
      {
        rule_id: "policy/s3-sse-kms",
        severity: "high",
        message: "encryption",
        resource: "aws_s3_bucket.b",
        reason: "sse_algorithm is set by a variable and needs a plan",
      },
      {
        rule_id: "policy/s3-sse-kms",
        severity: "high",
        message: "encryption",
        resource: "aws_s3_bucket.c",
        reason: "sse_algorithm is set by a variable and needs a plan",
      },
    ],
    repo: { skipped: "no plan JSON from the workflow in the workspace" },
  };
  const gateCoverage = {
    gaps: [
      "trivy did not run: trivy not installed",
      "this pull request adds 1 inline suppression directive(s) (infra/main.tf:3 AVD-AWS-0088); they apply once merged",
    ],
    counted: [
      "trivy did not run: trivy not installed",
      "this pull request adds 1 inline suppression directive(s); they apply once merged",
    ],
  };

  function stateFor(
    scanSession: Record<string, unknown>,
    visibility: "public" | "private" | undefined,
    details: FindingDetails = "auto",
  ) {
    const toolState = makeToolState({ scanSession } as never);
    decideFindingDetails(toolState, visibility, details);
    return toolState;
  }

  const warnings = () =>
    JSON.stringify([
      ...vi.mocked(core.warning).mock.calls,
      ...vi.mocked(core.error).mock.calls,
      ...vi.mocked(log.warning).mock.calls,
    ]);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ["public", "public"],
    ["unknown", undefined],
  ] as const)(
    "a %s repository's run counts the policy checks and names no rule or resource",
    async (_, visibility) => {
      const input = finalizeInput();
      input.toolState = stateFor({ policyGate: policyInconclusive }, visibility);
      input.toolContext = makeCtx(input.toolState);
      await finalizeSuccessRun(input);
      const message = inconclusiveGateFailure(input.toolState, true) ?? "";
      expect(message).toContain("policy-gate is Not verified (2 policy checks could not be judged");
      expect(message).toContain("repo policy: no plan JSON");
      expect(message).toContain("details: full");
      for (const named of NAMED) expect(message).not.toContain(named);
    },
  );

  it("a private repository's message, and one with details: full, still name them", async () => {
    for (const [visibility, details] of [
      ["private", "auto"],
      ["public", "full"],
    ] as const) {
      const toolState = stateFor({ policyGate: policyInconclusive }, visibility, details);
      const message = inconclusiveGateFailure(toolState, true) ?? "";
      expect(message).toContain("policy/s3-sse-kms on aws_s3_bucket.b");
      expect(message).not.toContain("details: full");
    }
  });

  it("counts them on a private repository with details: counts", async () => {
    const toolState = stateFor({ policyGate: policyInconclusive }, "private", "counts");
    const message = inconclusiveGateFailure(toolState, true) ?? "";
    expect(message).toContain("policy-gate is Not verified (2 policy checks could not be judged");
    for (const named of NAMED) expect(message).not.toContain(named);
  });

  it("keeps why a policy gate that crashed could not judge, which names no finding", async () => {
    const crashed = {
      verdict: "inconclusive",
      violations: [],
      inconclusive: [
        {
          rule_id: "(policy gate)",
          severity: "high",
          message: "the policy gate could not be evaluated",
          resource: "(policy gate)",
          reason: "evaluation failed: conftest exploded",
        },
      ],
      notes: [],
    };
    const message = inconclusiveGateFailure(stateFor({ policyGate: crashed }, "public"), true);
    expect(message).toContain("policy-gate is Not verified (evaluation failed: conftest exploded)");
    expect(message).not.toContain("details: full");
  });

  it("the success path: the findings gate's message, warning and log line count what its gaps name", async () => {
    const input = finalizeInput();
    input.toolState = stateFor({ gateConcerns: [], gateCoverage }, "public");
    input.toolContext = makeCtx(input.toolState);
    await finalizeSuccessRun(input);
    const message = inconclusiveGateFailure(input.toolState, true) ?? "";
    expect(outputValue("findings-gate")).toBe("inconclusive");
    for (const text of [message, warnings()]) {
      expect(text).toContain("adds 1 inline suppression directive(s); they apply once merged");
      expect(text).toContain("trivy did not run: trivy not installed");
      for (const named of NAMED) expect(text).not.toContain(named);
    }
    expect(message).toContain("details: full");
  });

  it("a private repository's findings gate names what its gaps name", async () => {
    const input = finalizeInput();
    input.toolState = stateFor({ gateConcerns: [], gateCoverage }, "private");
    input.toolContext = makeCtx(input.toolState);
    await finalizeSuccessRun(input);
    const message = inconclusiveGateFailure(input.toolState, true) ?? "";
    for (const text of [message, warnings()]) {
      expect(text).toContain("infra/main.tf:3 AVD-AWS-0088");
    }
    expect(message).not.toContain("details: full");
  });

  it("the error path: the inconclusive warning and log line count what the gaps name", async () => {
    const toolState = stateFor({ gateConcerns: [], gateCoverage }, "public");
    await writeRunErrorOutputs({ rendered: { comment: "c", summary: "s" } as never, toolState });
    expect(outputValue("findings-gate")).toBe("inconclusive");
    expect(warnings()).toContain("adds 1 inline suppression directive(s); they apply once merged");
    for (const named of NAMED) expect(warnings()).not.toContain(named);
  });

  it("a review that ends without an agent: the message and warning count what the gaps name", async () => {
    const toolState = stateFor({ gateConcerns: [], gateCoverage }, undefined);
    await finalizeWithoutAgent({ toolState, requiredControls: [], summary: "## scan only" });
    const message = inconclusiveGateFailure(toolState, true) ?? "";
    expect(message).toContain("findings-gate is Not verified");
    for (const text of [message, warnings()]) {
      expect(text).toContain("adds 1 inline suppression directive(s); they apply once merged");
      for (const named of NAMED) expect(text).not.toContain(named);
    }
  });
});

describe("the pull-requests output", () => {
  const heads = (entries: [number, string, string | undefined][]) =>
    new Map(entries.map(([n, ref, sha]) => [n, { headRef: ref, headSha: sha }]));

  it("is an empty list when the run opened no pull request", async () => {
    await finalizeSuccessRun(finalizeInput({}));
    expect(outputValue("pull-requests")).toBe("[]");
  });

  it("lists number, head ref and head commit of each pull request it opened", async () => {
    await finalizeSuccessRun(
      finalizeInput({
        createdPullRequestHeads: heads([
          [9, "remediate/b", "b".repeat(40)],
          [4, "remediate/a", undefined],
        ]),
      }),
    );
    expect(JSON.parse(outputValue("pull-requests") ?? "")).toEqual([
      { number: 4, head_ref: "remediate/a", head_sha: null },
      { number: 9, head_ref: "remediate/b", head_sha: "b".repeat(40) },
    ]);
  });

  it("reads the head again at the end of the run: the agent may have pushed since it opened", async () => {
    const input = finalizeInput({
      createdPullRequestHeads: heads([[4, "remediate/a", "a".repeat(40)]]),
    });
    const pulls = {
      get: vi.fn(async () => ({
        data: {
          number: 4,
          title: "t",
          body: "",
          state: "open",
          merged: false,
          draft: true,
          user: { login: "bot" },
          base: { ref: "main", repo: { full_name: "acme/infra" } },
          head: { ref: "remediate/a", sha: "c".repeat(40), repo: { full_name: "acme/infra" } },
          labels: [],
        },
      })),
    };
    Object.assign(input.toolContext, {
      octokit: { rest: { pulls } },
      repo: { owner: "acme", name: "infra" },
    });
    await finalizeSuccessRun(input);
    expect(JSON.parse(outputValue("pull-requests") ?? "")).toEqual([
      { number: 4, head_ref: "remediate/a", head_sha: "c".repeat(40) },
    ]);
  });

  it("keeps the recorded head when it cannot be read again", async () => {
    await finalizeSuccessRun(
      finalizeInput({ createdPullRequestHeads: heads([[4, "remediate/a", "a".repeat(40)]]) }),
    );
    expect(JSON.parse(outputValue("pull-requests") ?? "")).toEqual([
      { number: 4, head_ref: "remediate/a", head_sha: "a".repeat(40) },
    ]);
  });

  it("is set on the failure path and on a run that never started an agent", async () => {
    const toolState = makeToolState({
      createdPullRequestHeads: heads([[4, "remediate/a", "a".repeat(40)]]),
    });
    await writeRunErrorOutputs({
      rendered: { comment: "c", summary: "s" } as never,
      toolState,
    });
    expect(JSON.parse(outputValue("pull-requests") ?? "")).toHaveLength(1);

    vi.mocked(core.setOutput).mockClear();
    await finalizeWithoutAgent({ toolState: {} as ToolState, requiredControls: [], summary: "x" });
    expect(outputValue("pull-requests")).toBe("[]");
  });
});
