import { describe, expect, it } from "vitest";
import {
  type AgentUsage,
  agentHomeEnv,
  baseAgentEnv,
  buildAgentUsage,
  mergeAgentUsage,
} from "#app/agents/shared";

const entry = (overrides: Partial<AgentUsage>): AgentUsage => ({
  agent: "infraweaver",
  inputTokens: 0,
  outputTokens: 0,
  ...overrides,
});

describe("mergeAgentUsage", () => {
  it("returns undefined when both sides are undefined", () => {
    expect(mergeAgentUsage(undefined, undefined)).toBeUndefined();
  });

  it("returns a copy of b when a is undefined", () => {
    const b = entry({ inputTokens: 10 });
    expect(mergeAgentUsage(undefined, b)).toEqual(b);
  });

  it("returns a copy of a when b is undefined", () => {
    const a = entry({ inputTokens: 10 });
    expect(mergeAgentUsage(a, undefined)).toEqual(a);
  });

  it("sums inputTokens and outputTokens unconditionally", () => {
    const merged = mergeAgentUsage(
      entry({ inputTokens: 10, outputTokens: 5 }),
      entry({ inputTokens: 20, outputTokens: 7 }),
    );
    expect(merged?.inputTokens).toBe(30);
    expect(merged?.outputTokens).toBe(12);
  });

  it("keeps cache/cost fields undefined when both sides lack them", () => {
    // this matters so downstream aggregateUsage doesn't persist spurious 0s into the DB
    const merged = mergeAgentUsage(
      entry({ inputTokens: 10 }),
      entry({ inputTokens: 20 }),
    );
    expect(merged?.cacheReadTokens).toBeUndefined();
    expect(merged?.cacheWriteTokens).toBeUndefined();
    expect(merged?.costUsd).toBeUndefined();
  });

  it("sums cache and cost fields when either side reports them", () => {
    const merged = mergeAgentUsage(
      entry({ inputTokens: 10, cacheReadTokens: 100, costUsd: 0.01 }),
      entry({ inputTokens: 20, cacheWriteTokens: 50, costUsd: 0.02 }),
    );
    expect(merged?.cacheReadTokens).toBe(100);
    expect(merged?.cacheWriteTokens).toBe(50);
    expect(merged?.costUsd).toBeCloseTo(0.03, 10);
  });

  it("preserves the agent id of the left operand", () => {
    // the aggregator is called inside a single agent's run() — the agent label
    // is a fixed property of the harness, not something that can flip mid-run
    const merged = mergeAgentUsage(
      entry({ agent: "claude", inputTokens: 10 }),
      entry({ agent: "something-else", inputTokens: 20 }),
    );
    expect(merged?.agent).toBe("claude");
  });

  it("returns a fresh object rather than the input reference", () => {
    // callers treat AgentUsage as immutable; returning the input itself would
    // leak that invariant. mutating the returned value must not affect inputs.
    const a = entry({ inputTokens: 10 });
    const mergedWithUndef = mergeAgentUsage(a, undefined);
    expect(mergedWithUndef).not.toBe(a);
    expect(mergedWithUndef).toEqual(a);

    const b = entry({ inputTokens: 20 });
    const mergedFromUndef = mergeAgentUsage(undefined, b);
    expect(mergedFromUndef).not.toBe(b);
    expect(mergedFromUndef).toEqual(b);
  });
});

describe("buildAgentUsage", () => {
  const parts = (o: Partial<Parameters<typeof buildAgentUsage>[0]>) => ({
    agent: "claude",
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    costUsd: 0,
    ...o,
  });

  it("returns undefined when input, output, and cost are all zero", () => {
    expect(buildAgentUsage(parts({}))).toBeUndefined();
  });

  it("folds cache read/write into the billable inputTokens total", () => {
    const usage = buildAgentUsage(
      parts({ input: 10, cacheRead: 100, cacheWrite: 5, output: 7 }),
    );
    expect(usage).toEqual({
      agent: "claude",
      inputTokens: 115,
      outputTokens: 7,
      cacheReadTokens: 100,
      cacheWriteTokens: 5,
      costUsd: undefined,
    });
  });

  it("drops zero cache/cost fields to undefined (symmetry with mergeAgentUsage)", () => {
    const usage = buildAgentUsage(parts({ output: 3 }));
    expect(usage?.cacheReadTokens).toBeUndefined();
    expect(usage?.cacheWriteTokens).toBeUndefined();
    expect(usage?.costUsd).toBeUndefined();
    expect(usage?.inputTokens).toBe(0);
    expect(usage?.outputTokens).toBe(3);
  });

  it("emits usage for a cost-only run (no tokens reported)", () => {
    expect(buildAgentUsage(parts({ costUsd: 0.02 }))?.costUsd).toBeCloseTo(
      0.02,
      10,
    );
  });
});

describe("agentHomeEnv / baseAgentEnv", () => {
  it("redirects HOME/XDG into the tmpdir", () => {
    const home = agentHomeEnv("/tmp/infraweaver-xyz");
    expect(home.HOME).toBe("/tmp/infraweaver-xyz");
    expect(home.XDG_CONFIG_HOME.replace(/\\/g, "/")).toBe(
      "/tmp/infraweaver-xyz/.config",
    );
  });

  it("pins PWD to the repo dir and layers the home redirect over process.env", () => {
    const home = agentHomeEnv("/tmp/infraweaver-xyz");
    const env = baseAgentEnv(home, "/work/repo");
    expect(env.PWD).toBe("/work/repo");
    expect(env.HOME).toBe("/tmp/infraweaver-xyz");
    // carries the ambient env through
    expect(env.PATH).toBe(process.env.PATH);
  });
});
