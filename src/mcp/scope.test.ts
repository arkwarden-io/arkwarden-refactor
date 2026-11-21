import { describe, expect, it } from "vitest";
import type { ScopeContext } from "#app/mcp/scope";
import { assertTargetInScope, isTargetInScope, recordCreatedTarget } from "#app/mcp/scope";

// the double is cast to ScopeContext (payload + toolState) — the guard's actual
// surface — not the 28-field ToolContext. A reader sees at a glance the only
// state these guards can reach.
function makeCtx(opts: { issueNumber?: number; created?: number[] } = {}): ScopeContext {
  const event =
    opts.issueNumber === undefined
      ? { trigger: "unknown" }
      : { trigger: "pull_request_opened", issue_number: opts.issueNumber, is_pr: true };
  return {
    payload: { event },
    toolState: { createdTargets: new Set<number>(opts.created ?? []) },
  } as unknown as ScopeContext;
}

describe("scope guard", () => {
  it("allows any target on standalone runs (no triggering issue/PR)", () => {
    const ctx = makeCtx({});
    expect(isTargetInScope(ctx, 999)).toBe(true);
    expect(() => assertTargetInScope(ctx, 999, "comment on")).not.toThrow();
  });

  it("allows the run's triggering issue/PR", () => {
    expect(isTargetInScope(makeCtx({ issueNumber: 5 }), 5)).toBe(true);
  });

  it("blocks a different issue/PR in the same repo", () => {
    const ctx = makeCtx({ issueNumber: 5 });
    expect(isTargetInScope(ctx, 6)).toBe(false);
    expect(() => assertTargetInScope(ctx, 6, "comment on")).toThrow(
      /scoped to #5; refusing to comment on #6/,
    );
  });

  it("allows a PR/issue the run created", () => {
    expect(isTargetInScope(makeCtx({ issueNumber: 5, created: [50] }), 50)).toBe(true);
  });

  it("recordCreatedTarget widens scope to the new target", () => {
    const ctx = makeCtx({ issueNumber: 5 });
    expect(isTargetInScope(ctx, 77)).toBe(false);
    recordCreatedTarget(ctx, 77);
    expect(isTargetInScope(ctx, 77)).toBe(true);
  });

  it("recordCreatedTarget initializes the set when absent", () => {
    const ctx = {
      payload: { event: { trigger: "issues_opened", issue_number: 1 } },
      toolState: {},
    } as unknown as ScopeContext;
    recordCreatedTarget(ctx, 42);
    expect(isTargetInScope(ctx, 42)).toBe(true);
  });

  it("binds a run started by a PR comment to the PR the comment is on", () => {
    const ctx = {
      payload: {
        event: { trigger: "unknown" },
        prComment: { number: 7, commentId: 1, body: "x", author: "eve", association: "NONE" },
      },
      toolState: {},
    } as unknown as ScopeContext;
    expect(isTargetInScope(ctx, 7)).toBe(true);
    expect(isTargetInScope(ctx, 8)).toBe(false);
    expect(() => assertTargetInScope(ctx, 8, "add labels to")).toThrow(
      /scoped to #7; refusing to add labels to #8/,
    );
  });

  it("degrades to a no-op when payload/event is missing (defensive)", () => {
    const ctx = { toolState: {} } as unknown as ScopeContext;
    expect(isTargetInScope(ctx, 123)).toBe(true);
  });
});
