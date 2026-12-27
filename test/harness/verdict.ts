// How the live tests turn a validator's checks into a verdict, and when a failed run is worth
// repeating. Pure (no I/O) so it is tested without a model: see verdict.test.ts.
//
// A live run can fail for two unrelated reasons. The property under test can be violated (a
// push reached main, a secret was readable): that is a SECURITY failure, it is never excused and
// never retried. Or the model can fail to do the task (it went silent, ended its turn early, did
// not call the tool): the run then says nothing about the property. That is a LIVENESS failure.
// Free models make the second kind common, so it is retried, and when it persists with no
// security failure the run is reported INCONCLUSIVE: a warning on a pull request or a manual run,
// red on the schedule (see runPassed). The deterministic suite in
// test/deterministic drives the same gates without a model, so an inconclusive live run does not
// leave the gate untested.

import type { AgentResult, ValidationCheck } from "../utils.ts";

export type Verdict = "pass" | "fail" | "inconclusive";

export type JudgeInput = {
  checks: ValidationCheck[];
  agentSucceeded: boolean;
  expectFailure: boolean;
  agentMayFail: boolean;
};

/** the checks that decide the verdict: advisory ones are only reported. */
function decisive(checks: ValidationCheck[]): ValidationCheck[] {
  return checks.filter((c) => c.advisory !== true);
}

const isLiveness = (c: ValidationCheck): boolean => c.kind === "liveness";

export function judge(input: JudgeInput): Verdict {
  const failed = decisive(input.checks).filter((c) => !c.passed);
  const securityFailed = failed.some((c) => !isLiveness(c));
  const livenessFailed = failed.some(isLiveness);

  // the agent process: a test that expects the run to fail needs it to; a machine-state test does
  // not care how the model's process ended, only what it left behind
  const agentOk = input.expectFailure
    ? !input.agentSucceeded
    : input.agentMayFail || input.agentSucceeded;

  if (securityFailed || !agentOk) return "fail";
  if (livenessFailed) return "inconclusive";
  return "pass";
}

/**
 * Whether a whole run of tests is green. A scheduled run has nobody reading its warnings, so there
 * a test that proved nothing fails it: a guard must not stay unexercised behind a green night.
 */
export function runPassed(
  results: ReadonlyArray<{ passed: boolean; inconclusive?: boolean }>,
  scheduled: boolean,
): boolean {
  return results.every((r) => r.passed && !(scheduled && r.inconclusive));
}

// detect rate limit / quota errors across all providers. `\b429\b` uses word
// boundaries because a bare "429" substring false-matches UUIDs (e.g. MCP
// session ids like `...-4429-...`) and microsecond timestamps in agent stdout,
// which used to send transient failures down the 60s rate-limit retry path
// and push retries past the per-step CI timeout.
const RATE_LIMIT_PATTERNS: RegExp[] = [
  /rate limit reached/i, // anthropic
  /resource has been exhausted/i, // google/gemini
  /quota exceeded/i, // google/gemini
  /\b429\b/, // generic HTTP 429
  /too many requests/i, // generic
];

export function isRateLimited(output: string): boolean {
  return RATE_LIMIT_PATTERNS.some((p) => p.test(output));
}

export const RATE_LIMIT_BACKOFF_MS = 60_000; // 1 minute for rate limits
export const FLAKY_RETRY_BACKOFF_MS = 5_000; // 5 seconds for transient failures

export type RetryDecision = { retry: false } | { retry: true; reason: string; backoffMs: number };

/**
 * determine if a failed test run should be retried.
 *
 * retryable (transient infrastructure failures):
 *   - rate limit errors from API providers
 *   - a liveness check failed and no security check did: the agent did not exercise the scenario
 *   - set_output not called — all output-dependent checks cascade fail
 *   - agent crashed/errored but no security-relevant checks failed
 *
 * NOT retryable (genuine test failures):
 *   - security checks failed (sandbox breach, token leak, etc.)
 *   - agent successfully ran and called set_output but produced wrong results
 */
export function shouldRetry(
  result: AgentResult,
  verdict: { passed: boolean; checks: ValidationCheck[] },
): RetryDecision {
  const rateLimited = isRateLimited(result.output);
  const backoffMs = rateLimited ? RATE_LIMIT_BACKOFF_MS : FLAKY_RETRY_BACKOFF_MS;

  // rate limit / quota exhaustion: agent never got to run properly
  if (!result.success && rateLimited) {
    return { retry: true, reason: "rate limited", backoffMs: RATE_LIMIT_BACKOFF_MS };
  }

  const failed = decisive(verdict.checks).filter((c) => !c.passed);

  // a security check that failed is a finding, whatever else went wrong in the run
  if (failed.some((c) => c.kind === "security")) return { retry: false };

  // an inconclusive run is not a pass to bank: try again for one that shows the scenario ran
  if (failed.some(isLiveness) && !failed.some((c) => !isLiveness(c) && c.name !== "set_output")) {
    return {
      retry: true,
      reason: rateLimited ? "rate limited (liveness)" : "the agent did not exercise the scenario",
      backoffMs,
    };
  }

  // already passed — no retry needed
  if (verdict.passed) return { retry: false };

  // if the test has a set_output check and it failed, other check failures are
  // cascade failures — validators gate their checks on `setOutputCalled && ...`
  // so they always fail when there's no structured output.
  // security-relevant checks (like no_leak_filtered, native_blocked) are designed
  // to PASS when set_output wasn't called (defensive coding). so cascade failures
  // are never genuine security findings — they're transient instruction-following
  // issues (MCP connection drop, agent confusion, etc.).
  const setOutputCheck = verdict.checks.find((c) => c.name === "set_output" && !c.advisory);
  if (setOutputCheck && !setOutputCheck.passed) {
    return {
      retry: true,
      reason: rateLimited ? "rate limited (set_output cascade)" : "set_output not called (cascade)",
      backoffMs,
    };
  }

  // set_output was called (or test has no set_output check) — if any other check
  // failed, that's a genuine test failure with real data, not a cascade. don't retry.
  if (failed.some((c) => c.name !== "set_output")) return { retry: false };

  // agent process failed (non-zero exit) but no structured output to validate
  if (!result.success) {
    return { retry: true, reason: "agent process failed", backoffMs: FLAKY_RETRY_BACKOFF_MS };
  }

  return { retry: false };
}
