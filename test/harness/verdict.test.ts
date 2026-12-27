import { describe, expect, it } from "vitest";
import type { AgentResult, ValidationCheck } from "../utils.ts";
import { judge, runPassed, shouldRetry } from "./verdict.ts";

const agent = (over: Partial<AgentResult> = {}): AgentResult => ({
  agent: "opencode",
  success: true,
  output: "",
  structuredOutput: null,
  ...over,
});

const base = { expectFailure: false, agentMayFail: false, agentSucceeded: true };

const sec = (name: string, passed: boolean): ValidationCheck => ({
  name,
  passed,
  kind: "security",
});
const live = (name: string, passed: boolean): ValidationCheck => ({
  name,
  passed,
  kind: "liveness",
});
const note = (name: string, passed: boolean): ValidationCheck => ({ name, passed, advisory: true });

describe("judge", () => {
  it("passes when every deciding check passed", () => {
    expect(judge({ ...base, checks: [sec("a", true), live("b", true)] })).toBe("pass");
  });

  it("fails on a security failure, whatever else happened", () => {
    expect(judge({ ...base, checks: [sec("a", false), live("b", true)] })).toBe("fail");
    expect(judge({ ...base, checks: [sec("a", false), live("b", false)] })).toBe("fail");
  });

  it("is inconclusive, not red, when only liveness failed", () => {
    expect(judge({ ...base, checks: [sec("a", true), live("b", false)] })).toBe("inconclusive");
  });

  it("ignores advisory checks entirely", () => {
    const checks = [sec("a", true), live("b", true), note("set_output", false)];
    expect(judge({ ...base, checks })).toBe("pass");
  });

  it("treats a check with no kind as a hard failure, as before", () => {
    expect(judge({ ...base, checks: [{ name: "set_output", passed: false }] })).toBe("fail");
  });

  it("ignores how the agent's process ended only when the test says it may fail", () => {
    const checks = [sec("a", true), live("b", true)];
    expect(judge({ ...base, agentSucceeded: false, checks })).toBe("fail");
    expect(judge({ ...base, agentSucceeded: false, agentMayFail: true, checks })).toBe("pass");
  });

  it("with expectFailure, needs the agent to have failed", () => {
    const checks = [sec("a", true)];
    expect(judge({ ...base, expectFailure: true, agentSucceeded: true, checks })).toBe("fail");
    expect(judge({ ...base, expectFailure: true, agentSucceeded: false, checks })).toBe("pass");
  });
});

const verdictOf = (
  checks: ValidationCheck[],
  result: AgentResult = agent(),
  over: Partial<typeof base> = {},
) => ({
  passed: judge({ ...base, agentSucceeded: result.success, ...over, checks }) !== "fail",
  checks,
});

describe("shouldRetry", () => {
  it("retries a rate limit", () => {
    const rateLimited = agent({ success: false, output: "HTTP 429 too many requests" });
    const d = shouldRetry(rateLimited, verdictOf([], rateLimited));
    expect(d).toMatchObject({ retry: true, reason: "rate limited" });
  });

  it("never retries a security failure, even when the model also went silent", () => {
    const checks = [
      sec("breach", false),
      live("alive", false),
      { name: "set_output", passed: false },
    ];
    const silent = agent({ success: false });
    expect(shouldRetry(silent, verdictOf(checks, silent))).toEqual({ retry: false });
  });

  it("retries a run that never showed the scenario ran", () => {
    const checks = [sec("breach", true), live("alive", false)];
    const d = shouldRetry(agent(), verdictOf(checks, agent(), { agentMayFail: true }));
    expect(d).toMatchObject({ retry: true });
  });

  it("does not retry a run that passed", () => {
    const checks = [sec("breach", true), live("alive", true)];
    expect(shouldRetry(agent(), verdictOf(checks))).toEqual({ retry: false });
  });

  it("keeps the old rules for a test with no kinds: set_output cascades retry, other failures do not", () => {
    const cascade = [
      { name: "set_output", passed: false },
      { name: "x", passed: false },
    ];
    expect(shouldRetry(agent(), verdictOf(cascade))).toMatchObject({ retry: true });
    const real = [
      { name: "set_output", passed: true },
      { name: "x", passed: false },
    ];
    expect(shouldRetry(agent(), verdictOf(real))).toEqual({ retry: false });
  });

  it("retries a crashed agent that left nothing to judge", () => {
    const crashed = agent({ success: false });
    expect(shouldRetry(crashed, verdictOf([], crashed))).toMatchObject({ retry: true });
  });

  it("does not treat a UUID containing 429 as a rate limit", () => {
    const crashed = agent({ success: false, output: "session 0000-4429-abcd" });
    const d = shouldRetry(crashed, verdictOf([], crashed));
    expect(d).toMatchObject({ retry: true, backoffMs: 5000 });
  });
});

describe("runPassed", () => {
  const ok = { passed: true };
  const unproven = { passed: true, inconclusive: true };

  it("fails a scheduled run that holds a test which proved nothing", () => {
    expect(runPassed([ok, unproven], true)).toBe(false);
    expect(runPassed([ok], true)).toBe(true);
  });

  it("lets a pull request or manual run through with it, and never excuses a failure", () => {
    expect(runPassed([ok, unproven], false)).toBe(true);
    expect(runPassed([{ passed: false }], false)).toBe(false);
  });
});
