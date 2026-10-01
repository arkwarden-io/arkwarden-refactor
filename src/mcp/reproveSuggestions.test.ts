import { describe, expect, it, vi } from "vitest";
import { reproveStaleSuggestions } from "#app/mcp/reproveSuggestions";
import type { OpenInfraweaverThread } from "#app/mcp/reviewComments";
import { parseCommentMarker, renderCommentMarker } from "#app/mcp/reviewMarkers";
import type { SuggestionCandidate } from "#app/mcp/suggestionProver";
import { findingKey, type GateDelta } from "#app/mcp/terraform/scanDelta";
import { buildConcern } from "#app/mcp/terraform/types";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);

const finding = {
  concern: buildConcern({
    source: "trivy",
    rule: "AWS-0086",
    file: "main.tf",
    line: 9,
    severity: "high",
    category: "security",
    evidence: "public access block disabled",
    remediation_hint: null,
  }),
  address: "aws_s3_bucket_public_access_block.exports",
};
const delta: GateDelta = {
  baseSha: "c".repeat(40),
  headSha: HEAD,
  introduced: [finding],
  resolved: [],
  unchanged: [],
};

const root = (key: string, proven = true) =>
  `⚠️ public\n\n\`\`\`suggestion\n  block_public_acls = true\n\`\`\`\n\n${renderCommentMarker({ kind: "finding", key, proven })}`;

const thread = (over: Partial<OpenInfraweaverThread> = {}): OpenInfraweaverThread => ({
  isOutdated: false,
  span: { path: "main.tf", side: "RIGHT", startLine: 11, line: 11 },
  rootCommentId: 7,
  rootCommit: OLD,
  rootBody: root(findingKey(finding)),
  marker: { kind: "finding", key: findingKey(finding), proven: true },
  ...over,
});

const without = (key: "span" | "rootCommit"): OpenInfraweaverThread => {
  const t = thread();
  delete t[key];
  return t;
};

function run(threads: OpenInfraweaverThread[], proven = true) {
  const prove = vi.fn(async (candidates: SuggestionCandidate[]) =>
    candidates.map((c) => ({ index: c.index, proven, reason: "the re-scan agrees." })),
  );
  const reply = vi.fn(async () => {});
  return {
    prove,
    reply,
    result: reproveStaleSuggestions({ threads, delta, headSha: HEAD, prove, reply }),
  };
}

describe("reproveStaleSuggestions", () => {
  it("re-proves a stale proven suggestion at the thread's current lines and replies with them", async () => {
    const { prove, reply, result } = run([thread()]);
    expect(await result).toBe(1);
    expect(prove.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({
        path: "main.tf",
        startLine: 11,
        line: 11,
        suggestion: "  block_public_acls = true",
        finding,
      }),
    ]);
    const [commentId, body] = reply.mock.calls[0] as unknown as [number, string];
    expect(commentId).toBe(7);
    expect(body).toContain("@infraweaver apply");
    expect(parseCommentMarker(body)).toEqual({
      kind: "reproof",
      head: HEAD,
      startLine: 11,
      line: 11,
    });
  });

  it("leaves alone what is current, unproven, outdated, without a suggestion, or no longer introduced", async () => {
    const key = findingKey(finding);
    const { prove, result } = run([
      thread({ rootCommit: HEAD }),
      thread({ marker: { kind: "finding", key, proven: false } }),
      thread({ marker: { kind: "judgement" } }),
      { ...without("span"), isOutdated: true },
      thread({
        rootBody: `no block\n\n${renderCommentMarker({ kind: "finding", key, proven: true })}`,
      }),
      thread({ marker: { kind: "finding", key: "gone", proven: true } }),
      without("rootCommit"),
    ]);
    expect(await result).toBe(0);
    expect(prove).not.toHaveBeenCalled();
  });

  it("does not reply when the suggestion no longer holds", async () => {
    const { reply, result } = run([thread()], false);
    expect(await result).toBe(0);
    expect(reply).not.toHaveBeenCalled();
  });
});
