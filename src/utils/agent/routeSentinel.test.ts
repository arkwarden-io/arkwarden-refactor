/**
 * Tests for the one env-sentinel predicate every non-native model route uses.
 *
 * The blank-sentinel case is the reason this module exists: the five copies it
 * replaced disagreed about it, and the two that used a bare
 * `process.env[x]?.trim()` would activate a route whose credentials were never
 * configured.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { matchesRouteSentinel } from "#app/utils/agent/routeSentinel";

const ENV = "TEST_ROUTE_MODEL_ID";
let original: string | undefined;

beforeEach(() => {
  original = process.env[ENV];
});
afterEach(() => {
  if (original === undefined) delete process.env[ENV];
  else process.env[ENV] = original;
});

describe("matchesRouteSentinel", () => {
  it("matches when the sentinel is set and equals the model", () => {
    process.env[ENV] = "eu.anthropic.claude-opus-4-7";
    expect(matchesRouteSentinel(ENV, "eu.anthropic.claude-opus-4-7")).toBe(true);
  });

  it("does not match a different model", () => {
    process.env[ENV] = "eu.anthropic.claude-opus-4-7";
    expect(matchesRouteSentinel(ENV, "gpt-5")).toBe(false);
  });

  it("does not match when the sentinel is unset", () => {
    delete process.env[ENV];
    expect(matchesRouteSentinel(ENV, "gpt-5")).toBe(false);
  });

  it("does not match an undefined model, even with a sentinel set", () => {
    process.env[ENV] = "eu.anthropic.claude-opus-4-7";
    expect(matchesRouteSentinel(ENV, undefined)).toBe(false);
  });

  it("never matches an undefined model against an unset sentinel", () => {
    delete process.env[ENV];
    expect(matchesRouteSentinel(ENV, undefined)).toBe(false);
  });

  it("treats a BLANK sentinel as absent — the drift the five copies disagreed on", () => {
    // A bare `process.env[x]?.trim()` yields "", which is not `undefined` and so
    // compared equal to an empty model id, activating an unconfigured route.
    process.env[ENV] = "";
    expect(matchesRouteSentinel(ENV, "")).toBe(false);
    process.env[ENV] = "   ";
    expect(matchesRouteSentinel(ENV, "")).toBe(false);
    expect(matchesRouteSentinel(ENV, "   ")).toBe(false);
  });

  it("trims the sentinel but NOT the model — padding from the resolver stays visible", () => {
    process.env[ENV] = "  gpt-5  ";
    expect(matchesRouteSentinel(ENV, "gpt-5")).toBe(true);
    expect(matchesRouteSentinel(ENV, "  gpt-5  ")).toBe(false);
  });

  it("is exact, not a prefix or substring match", () => {
    process.env[ENV] = "claude-opus";
    expect(matchesRouteSentinel(ENV, "claude-opus-4-7")).toBe(false);
    expect(matchesRouteSentinel(ENV, "claude")).toBe(false);
  });

  it("matches an id containing a slash — the HuggingFace case the slash heuristic breaks on", () => {
    process.env[ENV] = "meta-llama/Llama-3.3-70B-Instruct";
    expect(matchesRouteSentinel(ENV, "meta-llama/Llama-3.3-70B-Instruct")).toBe(true);
  });
});
