import { describe, expect, it } from "vitest";
import {
  DispatchRecorder,
  describeDispatchTally,
  formatDispatchSummary,
  subagentTokenShare,
} from "#app/agents/dispatchMetrics";
import { ORCHESTRATOR_LABEL } from "#app/agents/sessionLabeler";

describe("DispatchRecorder — counts", () => {
  it("counts each dispatch and keeps a per-label breakdown", () => {
    const r = new DispatchRecorder();
    r.recordDispatch("lens:iam");
    r.recordDispatch("lens:cost");
    r.recordDispatch("lens:iam");

    const tally = r.tally();
    expect(tally.dispatches).toBe(3);
    expect([...tally.byLabel.entries()].sort()).toEqual([
      ["lens:cost", 1],
      ["lens:iam", 2],
    ]);
  });

  it("hands back a snapshot the caller cannot mutate into the recorder", () => {
    const r = new DispatchRecorder();
    r.recordDispatch("lens:iam");
    const tally = r.tally();
    (tally.byLabel as Map<string, number>).set("lens:forged", 99);
    expect(r.tally().byLabel.has("lens:forged")).toBe(false);
  });
});

describe("DispatchRecorder — token attribution", () => {
  it("splits orchestrator from subagent", () => {
    const r = new DispatchRecorder();
    r.recordTokens(ORCHESTRATOR_LABEL, 8_000);
    r.recordTokens("lens:iam", 1_500);
    r.recordTokens("lens:cost", 500);

    const tally = r.tally();
    expect(tally.orchestratorTokens).toBe(8_000);
    expect(tally.subagentTokens).toBe(2_000);
    expect(subagentTokenShare(tally)).toBeCloseTo(0.2, 5);
  });

  it("counts an UNNAMED session as a subagent, never as the orchestrator", () => {
    // the failure this guards: the labeler returns the orchestrator label for
    // any session it could not bind, so a "not orchestrator ⇒ subagent" rule
    // written the other way round (`=== subagent-ish` matching) would silently
    // credit unattributable subagent tokens to the orchestrator and make the
    // routing change look free. Only an EXACT orchestrator label counts as one.
    const r = new DispatchRecorder();
    r.recordTokens("", 100);
    r.recordTokens("subagent", 100);
    expect(r.tally().subagentTokens).toBe(200);
    expect(r.tally().orchestratorTokens).toBe(0);
  });

  it("ignores non-positive and non-finite token counts", () => {
    const r = new DispatchRecorder();
    r.recordTokens(ORCHESTRATOR_LABEL, 0);
    r.recordTokens(ORCHESTRATOR_LABEL, -50);
    r.recordTokens(ORCHESTRATOR_LABEL, Number.NaN);
    r.recordTokens("lens:iam", Number.POSITIVE_INFINITY);
    expect(subagentTokenShare(r.tally())).toBeNull();
  });

  it("distinguishes 'nothing attributed' from 'specialists cost nothing'", () => {
    const empty = new DispatchRecorder().tally();
    expect(subagentTokenShare(empty)).toBeNull();

    const soloRun = new DispatchRecorder();
    soloRun.recordTokens(ORCHESTRATOR_LABEL, 5_000);
    expect(subagentTokenShare(soloRun.tally())).toBe(0);
  });
});

describe("dispatch rendering", () => {
  it("stays silent for a run with no dispatches and no usage", () => {
    const tally = new DispatchRecorder().tally();
    expect(describeDispatchTally(tally)).toBe("");
    expect(formatDispatchSummary(tally)).toBe("");
  });

  it("reports an explicit 'none' once a solo run has attributed usage", () => {
    // a solo run IS the baseline half of "before/after the routing change", so
    // zero dispatches is a measurement, not an absence of one.
    const r = new DispatchRecorder();
    r.recordTokens(ORCHESTRATOR_LABEL, 5_000);
    expect(describeDispatchTally(r.tally())).toBe("» specialist dispatch: none this run");
    expect(formatDispatchSummary(r.tally())).toContain("**Dispatches:** 0");
  });

  it("renders counts, labels and the share on one stdout line", () => {
    const r = new DispatchRecorder();
    r.recordDispatch("lens:iam");
    r.recordDispatch("lens:iam");
    r.recordDispatch("lens:cost");
    r.recordTokens(ORCHESTRATOR_LABEL, 7_500);
    r.recordTokens("lens:iam", 2_500);

    const line = describeDispatchTally(r.tally());
    expect(line).toContain("specialist dispatch: 3");
    expect(line).toContain("lens:iam×2");
    expect(line).toContain("lens:cost");
    expect(line).toContain("25.0% of billable tokens (2,500 of 10,000)");
  });

  it("carries its own accuracy caveat into the job summary", () => {
    // a coarse number presented without its limits is how a reader draws a
    // per-lens conclusion the data cannot support.
    const r = new DispatchRecorder();
    r.recordDispatch("lens:iam");
    r.recordTokens(ORCHESTRATOR_LABEL, 100);
    r.recordTokens("lens:iam", 100);

    const md = formatDispatchSummary(r.tally());
    expect(md).toContain("<summary>Specialist dispatch</summary>");
    expect(md).toContain("`lens:iam` — 1");
    expect(md).toContain("**Subagents:** 100 billable tokens (50.0%)");
    expect(md).toContain("orchestrator-vs-subagent only");
  });

  it("says the split is unavailable rather than implying a free run", () => {
    // dispatches with no attributed usage means attribution failed — reporting
    // 0% would be a claim the specialists were free, which is the exact wrong
    // conclusion for a cost watch to hand someone.
    const r = new DispatchRecorder();
    r.recordDispatch("lens:iam");
    expect(describeDispatchTally(r.tally())).toContain("token split unavailable");
    expect(formatDispatchSummary(r.tally())).toContain("**Token split:** unavailable");
  });
});
