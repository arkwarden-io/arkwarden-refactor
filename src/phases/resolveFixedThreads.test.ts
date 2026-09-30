import type { Octokit } from "@octokit/rest";
import { describe, expect, it, vi } from "vitest";
import { renderCommentMarker } from "#app/mcp/reviewMarkers";
import { findingKey, type GateDelta } from "#app/mcp/terraform/scanDelta";
import { buildConcern } from "#app/mcp/terraform/types";
import { resolveFixedFindingThreads } from "#app/phases/resolveFixedThreads";

const concern = (rule: string) =>
  buildConcern({
    source: "trivy",
    rule,
    file: "network.tf",
    line: 11,
    severity: "high",
    category: "security",
    evidence: rule,
    remediation_hint: null,
  });
const STILL = { concern: concern("AWS-0107"), address: "aws_security_group.bastion" };
const GONE = { concern: concern("AWS-0104"), address: "aws_security_group.bastion" };

const delta: GateDelta = {
  baseSha: "b".repeat(40),
  headSha: "c0ffee1234".padEnd(40, "0"),
  introduced: [STILL],
  resolved: [],
  unchanged: [],
};

const thread = (id: string, body: string, login = "github-actions[bot]", type = "Bot") => ({
  id,
  isResolved: false,
  isOutdated: false,
  path: "network.tf",
  line: 11,
  diffSide: "RIGHT",
  comments: {
    nodes: [{ databaseId: Number(id.slice(1)), body, author: { login, __typename: type } }],
  },
});
const finding = (f: typeof STILL, proven = false) =>
  `x\n${renderCommentMarker({ kind: "finding", key: findingKey(f), proven })}`;

function octokit(threads: unknown[], resolve: () => Promise<unknown> = async () => ({})) {
  const graphql = vi.fn(async (query: string, _vars?: unknown) => {
    if (query.includes("resolveReviewThread")) return resolve();
    return {
      repository: {
        pullRequest: {
          reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: threads },
        },
      },
    };
  });
  const createReplyForReviewComment = vi.fn(async () => ({}));
  return {
    graphql,
    createReplyForReviewComment,
    octokit: { graphql, rest: { pulls: { createReplyForReviewComment } } } as unknown as Octokit,
  };
}

const run = (o: Octokit) =>
  resolveFixedFindingThreads({ octokit: o, owner: "o", name: "r", pullNumber: 5, delta });

describe("resolveFixedFindingThreads", () => {
  it("resolves only the threads of findings no longer introduced, and replies in them", async () => {
    const o = octokit([
      thread("T1", finding(STILL)),
      thread("T2", finding(GONE)),
      thread("T3", `x\n${renderCommentMarker({ kind: "judgement" })}`),
      thread("T4", finding(GONE), "mallory", "User"),
    ]);
    expect(await run(o.octokit)).toEqual({ resolved: 1, unresolved: 0 });
    const resolved = o.graphql.mock.calls.filter(([q]) => q.includes("resolveReviewThread"));
    expect(resolved.map(([, v]) => (v as { threadId: string } | undefined)?.threadId)).toEqual([
      "T2",
    ]);
    expect(o.createReplyForReviewComment).toHaveBeenCalledWith(
      expect.objectContaining({ comment_id: 2, body: expect.stringContaining("`c0ffee1`") }),
    );
  });

  it("stops at the first refusal and counts the rest as left open", async () => {
    const o = octokit([thread("T2", finding(GONE)), thread("T5", finding(GONE))], async () => {
      throw Object.assign(new Error("Resource not accessible by integration"), {
        errors: [{ type: "FORBIDDEN" }],
      });
    });
    expect(await run(o.octokit)).toEqual({ resolved: 0, unresolved: 2 });
    expect(o.graphql.mock.calls.filter(([q]) => q.includes("resolveReviewThread"))).toHaveLength(1);
    expect(o.createReplyForReviewComment).not.toHaveBeenCalled();
  });
});
