import { beforeEach, describe, expect, it, vi } from "vitest";
import { reproveStaleSuggestions } from "#app/mcp/reproveSuggestions";
import type { OpenInfraweaverThread } from "#app/mcp/reviewComments";
import { parseCommentMarker, renderCommentMarker } from "#app/mcp/reviewMarkers";
import type { SuggestionCandidate } from "#app/mcp/suggestionProver";
import { findingKey, type GateDelta } from "#app/mcp/terraform/scanDelta";
import { buildConcern } from "#app/mcp/terraform/types";
import { log } from "#app/utils/cli";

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

const without = (
  key: "span" | "rootCommit" | "rootCommentId" | "marker",
): OpenInfraweaverThread => {
  const t = thread();
  delete t[key];
  return t;
};

const info = vi.spyOn(log, "info").mockImplementation(() => {});
const warning = vi.spyOn(log, "warning").mockImplementation(() => {});

function run(
  threads: OpenInfraweaverThread[],
  proven = true,
  over: { index?: number; reply?: (rootCommentId: number) => Promise<void> } = {},
) {
  const prove = vi.fn(async (candidates: SuggestionCandidate[]) =>
    candidates.map((c) => ({
      index: over.index ?? c.index,
      proven,
      reason: "the re-scan agrees.",
    })),
  );
  const reply = vi.fn(over.reply ?? (async (_rootCommentId: number, _body: string) => {}));
  return {
    prove,
    reply,
    result: reproveStaleSuggestions({ threads, delta, headSha: HEAD, prove, reply }),
  };
}

describe("reproveStaleSuggestions", () => {
  beforeEach(() => vi.clearAllMocks());

  it("re-proves a stale proven suggestion at the thread's current lines and replies with them", async () => {
    const { prove, reply, result } = run([thread()]);
    expect(await result).toBe(1);
    expect(prove.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({
        index: 0,
        path: "main.tf",
        side: "RIGHT",
        startLine: 11,
        line: 11,
        suggestion: "  block_public_acls = true",
        finding,
      }),
    ]);
    const [commentId, body] = reply.mock.calls[0] as unknown as [number, string];
    expect(commentId).toBe(7);
    expect(body).toBe(
      "✅ Still proven by re-scan on `aaaaaaa` — comment `@infraweaver apply` to commit it.\n\n" +
        renderCommentMarker({ kind: "reproof", head: HEAD, startLine: 11, line: 11 }),
    );
    expect(parseCommentMarker(body)).toEqual({
      kind: "reproof",
      head: HEAD,
      startLine: 11,
      line: 11,
    });
    expect(info).toHaveBeenCalledWith(
      "» suggestion re-proof: thread 7 still proven — the re-scan agrees.",
    );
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
      without("marker"),
      without("rootCommentId"),
      thread({ span: { path: "main.tf", side: "LEFT", startLine: 11, line: 11 } }),
    ]);
    expect(await result).toBe(0);
    expect(prove).not.toHaveBeenCalled();
  });

  it("does not reply when the suggestion no longer holds", async () => {
    const { reply, result } = run([thread()], false);
    expect(await result).toBe(0);
    expect(reply).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(
      "» suggestion re-proof: thread 7 not proven — the re-scan agrees.",
    );
  });

  it("ignores a proof for a candidate it did not send", async () => {
    const { reply, result } = run([thread()], true, { index: 5 });
    expect(await result).toBe(0);
    expect(reply).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(
      "» suggestion re-proof: thread ? still proven — the re-scan agrees.",
    );
  });

  it("counts only the replies that were posted, and carries on past a failed one", async () => {
    const { reply, result } = run([thread(), thread({ rootCommentId: 8 })], true, {
      reply: async (rootCommentId) => {
        if (rootCommentId === 7) throw new Error("denied");
      },
    });
    expect(await result).toBe(1);
    expect(reply).toHaveBeenCalledTimes(2);
    expect(warning).toHaveBeenCalledWith(
      "» suggestion re-proof: could not reply on thread 7 — Error: denied",
    );
  });
});
