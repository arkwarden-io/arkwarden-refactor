import { describe, expect, it } from "vitest";
import type { ScopeContext } from "#app/mcp/scope";
import {
  assertTargetInScope,
  bindTriggeringPull,
  isTargetInScope,
  recordCheckedOutPull,
  recordCreatedTarget,
} from "#app/mcp/scope";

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

describe("scope guard of an Import hand-off run", () => {
  // a hand-off arrives on a dispatch: its event names nothing, but it reads imported cloud data
  const handoff = (created: number[] = []) =>
    ({
      payload: {
        event: { trigger: "unknown" },
        importHandoff: { branch: "arkwarden/import-3", pr: 3, stage: "plan" },
      },
      toolState: { createdTargets: new Set<number>(created) },
    }) as unknown as ScopeContext;

  it("binds writes to the import PR, with no outsider text read", () => {
    const ctx = handoff();
    expect(isTargetInScope(ctx, 3)).toBe(true);
    expect(isTargetInScope(ctx, 4)).toBe(false);
    expect(() => assertTargetInScope(ctx, 4, "comment on")).toThrow(/scoped to #3/);
  });

  it("still lets the run write to a pull request it opened", () => {
    expect(isTargetInScope(handoff([8]), 8)).toBe(true);
  });
});

describe("scope guard once the run has read outsider text", () => {
  function markedCtx(opts: { checkedOut?: number; created?: number[] } = {}): ScopeContext {
    const ctx = makeCtx(opts.created ? { created: opts.created } : {});
    ctx.toolState.untrustedTextReason = "this run read a comment written by @mallory";
    if (opts.checkedOut !== undefined) recordCheckedOutPull(ctx, opts.checkedOut);
    return ctx;
  }

  it("binds a standalone run to the pull request it checked out", () => {
    const ctx = markedCtx({ checkedOut: 7 });
    expect(isTargetInScope(ctx, 7)).toBe(true);
    expect(isTargetInScope(ctx, 8)).toBe(false);
    expect(() => assertTargetInScope(ctx, 8, "comment on")).toThrow(/scoped to #7/);
  });

  it("keeps the first pull request: a later checkout cannot rebind the run", () => {
    const ctx = markedCtx({ checkedOut: 7 });
    recordCheckedOutPull(ctx, 8);
    expect(isTargetInScope(ctx, 7)).toBe(true);
    expect(isTargetInScope(ctx, 8)).toBe(false);
  });

  describe("bound by the triggering event", () => {
    // a review, review comment or review thread event: no scoped number, but a pull request
    const reviewCtx = () => {
      const ctx = {
        payload: {
          event: { trigger: "unknown" },
          trigger: { eventName: "pull_request_review", pullNumber: 7 },
        },
        toolState: { untrustedTextReason: "this run was started by text from someone" },
      } as unknown as ScopeContext;
      bindTriggeringPull(ctx);
      return ctx;
    };

    it("is bound to the event's pull request before any checkout", () => {
      const ctx = reviewCtx();
      expect(isTargetInScope(ctx, 7)).toBe(true);
      expect(isTargetInScope(ctx, 8)).toBe(false);
    });

    it("cannot be moved by a first checkout of another pull request", () => {
      const ctx = reviewCtx();
      recordCheckedOutPull(ctx, 8);
      expect(isTargetInScope(ctx, 7)).toBe(true);
      expect(isTargetInScope(ctx, 8)).toBe(false);
      expect(() => assertTargetInScope(ctx, 8, "comment on")).toThrow(/scoped to #7/);
    });

    it("leaves the first checkout to decide when the event is about no pull request", () => {
      const ctx = {
        payload: { event: { trigger: "unknown" }, trigger: { eventName: "issues" } },
        toolState: { untrustedTextReason: "x" },
      } as unknown as ScopeContext;
      bindTriggeringPull(ctx);
      expect(ctx.toolState.boundPullNumber).toBeUndefined();
      recordCheckedOutPull(ctx, 8);
      expect(isTargetInScope(ctx, 8)).toBe(true);
    });

    it("binds a run no read has marked yet, so a later mark finds it bound", () => {
      const ctx = reviewCtx();
      delete ctx.toolState.untrustedTextReason;
      expect(isTargetInScope(ctx, 9)).toBe(true);
      ctx.toolState.untrustedTextReason = "this run read a comment written by @mallory";
      expect(isTargetInScope(ctx, 9)).toBe(false);
      expect(isTargetInScope(ctx, 7)).toBe(true);
    });
  });

  it("still lets it write to a pull request it opened itself", () => {
    expect(isTargetInScope(markedCtx({ checkedOut: 7, created: [50] }), 50)).toBe(true);
  });

  it("refuses everything when there is no pull request to bind to", () => {
    expect(isTargetInScope(markedCtx(), 7)).toBe(false);
  });

  it("binds a run started by a pull-request comment to that pull request", () => {
    const ctx = {
      payload: { event: { trigger: "unknown" }, prComment: { number: 4 } },
      toolState: { createdTargets: new Set<number>() },
    } as unknown as ScopeContext;
    expect(isTargetInScope(ctx, 4)).toBe(true);
    expect(isTargetInScope(ctx, 5)).toBe(false);
  });
});
