import { describe, expect, it } from "vitest";
import {
  foldedFindingsStillIntroduced,
  formatOverflowNote,
  limitInlineComments,
} from "#app/mcp/reviewCommentLimit";
import { findingKeysIn, renderCommentMarker } from "#app/mcp/reviewMarkers";
import { findingKey, type GateDelta } from "#app/mcp/terraform/scanDelta";
import { buildConcern, type Severity } from "#app/mcp/terraform/types";

const at = (line: number, body: string) => ({ path: "main.tf", line, body });

describe("limitInlineComments", () => {
  it("keeps everything at or under the limit, and when the limit is 0, negative or unset", () => {
    const three = [at(1, "ℹ️ a"), at(2, "ℹ️ b"), at(3, "ℹ️ c")];
    for (const limit of [3, 10, 0, -1, undefined]) {
      expect(limitInlineComments(three, limit)).toEqual({ kept: three, overflow: [] });
    }
  });

  it("keeps 🚨 before ⚠️ before the rest, and posts them in the order written", () => {
    const comments = [at(1, "ℹ️ note"), at(2, "⚠️ warn"), at(3, "🚨 block"), at(4, "plain")];
    const { kept, overflow } = limitInlineComments(comments, 2);
    expect(kept.map((c) => c.line)).toEqual([2, 3]);
    expect(overflow.map((c) => c.line)).toEqual([1, 4]);
  });

  it("puts a proven fix ahead of an equal comment without one", () => {
    const proven = "⚠️ warn\n\n```suggestion\nx\n```\n\n✅ **Proven by re-scan** — gone";
    const { kept } = limitInlineComments([at(1, "⚠️ warn"), at(2, proven)], 1);
    expect(kept.map((c) => c.line)).toEqual([2]);
  });

  it("never lets a proven fix outrank a more severe comment", () => {
    const provenNote = "ℹ️ note\n\n✅ **Proven by re-scan** — gone";
    const { kept } = limitInlineComments([at(1, provenNote), at(2, "🚨 block")], 1);
    expect(kept.map((c) => c.line)).toEqual([2]);
  });

  it("breaks ties by the order the reviewer wrote them", () => {
    const { kept } = limitInlineComments([at(1, "⚠️ a"), at(2, "⚠️ b"), at(3, "⚠️ c")], 2);
    expect(kept.map((c) => c.line)).toEqual([1, 2]);
  });

  it("reads the unqualified ⚠ marker as a warning", () => {
    const { kept } = limitInlineComments([at(1, "ℹ️ note"), at(2, "⚠ warn")], 1);
    expect(kept.map((c) => c.line)).toEqual([2]);
  });

  it("ranks an unmarked comment mid-way — the marker is optional, so its absence says nothing", () => {
    // behind 🚨, level with ⚠️ (so the order written decides), ahead of ℹ️
    expect(limitInlineComments([at(1, "ℹ️ note"), at(2, "plain")], 1).kept[0]?.line).toBe(2);
    expect(limitInlineComments([at(1, "plain"), at(2, "⚠️ warn")], 1).kept[0]?.line).toBe(1);
    expect(limitInlineComments([at(1, "plain"), at(2, "🚨 block")], 1).kept[0]?.line).toBe(2);
  });

  it("puts a proven unmarked fix ahead of an unproven ⚠️", () => {
    const proven = "plain\n\n✅ **Proven by re-scan** — gone";
    const { kept } = limitInlineComments([at(1, "⚠️ warn"), at(2, proven)], 1);
    expect(kept.map((c) => c.line)).toEqual([2]);
  });

  it("ranks a comment tied to a finding by the finding's severity, not its marker", () => {
    const severities = new Map<number, Severity>([
      [3, "critical"],
      [4, "low"],
    ]);
    const severityOf = (c: { line?: number }) => severities.get(c.line ?? 0);
    const comments = [at(1, "⚠️ warn"), at(2, "🚨 block"), at(3, "unmarked"), at(4, "🚨 on a low")];
    const { kept, overflow } = limitInlineComments(comments, 2, severityOf);
    // the unmarked critical stays inline; the 🚨 on a low finding ranks as low
    expect(kept.map((c) => c.line)).toEqual([2, 3]);
    expect(overflow.map((c) => c.line)).toEqual([1, 4]);
  });
});

describe("formatOverflowNote", () => {
  it("says nothing when nothing overflowed", () => {
    expect(formatOverflowNote([], 25)).toBe("");
  });

  it("names the limit and the setting, and keeps each folded comment whole under its place", () => {
    const note = formatOverflowNote([at(4, "ℹ️ tags missing\n\nmore detail")], 25);
    expect(note).toContain("posts at most 25 inline comments (`review_comment_limit`)");
    expect(note).toContain("so 1 more is listed here instead:");
    expect(note).toContain(
      "<details><summary><code>main.tf:4</code> — ℹ️ tags missing</summary>\n\n" +
        "ℹ️ tags missing\n\nmore detail\n\n</details>",
    );
  });

  it("keeps a folded suggestion and its proof", () => {
    const body = "⚠️ warn\n\n```suggestion\nx = 1\n```\n\n✅ **Proven by re-scan** — gone";
    expect(formatOverflowNote([at(4, body)], 1)).toContain(body);
  });

  it("links each folded comment to its line when the caller can", () => {
    const note = formatOverflowNote(
      [at(4, "x"), { path: "a b.tf", line: undefined, body: "y" }],
      1,
      (c) => `https://github.test/o/r/blob/sha/${encodeURI(c.path)}${c.line ? `#L${c.line}` : ""}`,
    );
    expect(note).toContain('<a href="https://github.test/o/r/blob/sha/main.tf#L4">main.tf:4</a>');
    expect(note).toContain('<a href="https://github.test/o/r/blob/sha/a%20b.tf">a b.tf</a>');
  });

  it("agrees in number", () => {
    const note = formatOverflowNote([at(1, "a"), at(2, "b")], 1);
    expect(note).toContain("so 2 more are listed here instead:");
  });

  it("cannot be broken out of by markup in a path", () => {
    const note = formatOverflowNote([{ path: 'a<b>"`.tf', line: 1, body: "x" }], 1);
    expect(note).toContain("<summary><code>a&lt;b&gt;&quot;`.tf:1</code>");
  });

  it("shows a comment whose markup would not close inside its block as text", () => {
    // an unclosed <details> or fence would swallow the rest of the review body
    for (const body of ["<details><summary>x", "```hcl\nx = 1", "<!-- x", "a ``` b\n```\nc"]) {
      const note = formatOverflowNote([at(1, body), at(2, "after")], 1);
      const fence = note.includes("````") ? "````" : "```";
      expect(note).toContain(`${fence}text\n${body}\n${fence}`);
      expect(note).toContain("<summary><code>main.tf:2</code> — after</summary>");
    }
  });

  it("reads a fence as closed only by its own character, at least as long, and sees <pre>", () => {
    for (const body of ["```hcl\nx = 1\n~~~", "````\nx\n```", "<pre>\nraw", "~~~\nx\n```"]) {
      const note = formatOverflowNote([at(1, body), at(2, "after")], 1);
      expect(note).toContain(`text\n${body}\n`);
      expect(note).toContain("<summary><code>main.tf:2</code> — after</summary>");
    }
    for (const body of ["```hcl\nx = 1\n```", "~~~\nx\n~~~", "````\n```\n````", "<pre>x</pre>"]) {
      expect(formatOverflowNote([at(1, body), at(2, "after")], 1)).not.toContain("text\n");
    }
  });

  it("gives the room for a comment in full to the most important first, listing in written order", () => {
    // room for one in full: the 🚨 written last gets it, not the ⚠️ written first
    const long = at(1, `⚠️ long\n\n${"detail ".repeat(4_000)}`);
    const critical = at(2, `🚨 critical\n\n${"why ".repeat(500)}`);
    const note = formatOverflowNote([long, critical], 1);
    expect(note).toContain("<summary><code>main.tf:2</code> — 🚨 critical</summary>");
    expect(note).not.toContain("<summary><code>main.tf:1</code>");
    expect(note.indexOf("main.tf:1")).toBeLessThan(note.indexOf("main.tf:2"));
    // a scanner severity outranks the marker
    const ranked = formatOverflowNote([critical, long], 1, undefined, (c) =>
      c === long ? "critical" : "low",
    );
    expect(ranked).toContain("<summary><code>main.tf:1</code> — ⚠️ long</summary>");
  });

  it("keeps a text-shown comment's hidden marker out of the text", () => {
    const marker = renderCommentMarker({ kind: "finding", key: "trivy|R|dir|a.b", proven: false });
    const note = formatOverflowNote(
      [at(1, `⚠️ x\n\n\`\`\`hcl\nopen = 1\n${marker}`), at(2, "y")],
      1,
    );
    expect(note).toContain(`\`\`\`\`text\n⚠️ x\n\n\`\`\`hcl\nopen = 1\n\`\`\`\`\n${marker}`);
    expect(findingKeysIn(note)).toEqual(["trivy|R|dir|a.b"]);
  });

  it("lists a comment with no line by its path alone", () => {
    expect(formatOverflowNote([{ path: "main.tf", body: "x" }], 1)).toContain(
      "<summary><code>main.tf</code> — x</summary>",
    );
  });

  it("stays within its share of GitHub's body limit, keeping place, gist and finding marker", () => {
    const marker = renderCommentMarker({ kind: "finding", key: "trivy|R|dir|a.b", proven: false });
    const big = (i: number) => at(i + 1, `⚠️ finding ${i}\n\n${"detail ".repeat(1_000)}\n${marker}`);
    const many = Array.from({ length: 40 }, (_, i) => big(i));
    const note = formatOverflowNote(many, 5);
    expect(note.length).toBeLessThanOrEqual(30_000);
    const full = note.split("<details>").length - 1;
    expect(full).toBeGreaterThan(0);
    expect(full).toBeLessThan(40);
    // the rest by place and first line, each still carrying its finding marker
    expect(note).toContain("- `main.tf:40` — ⚠️ finding 39");
    expect(note.split(marker).length - 1).toBe(40);
    expect(note).toContain(
      `${40 - full} of them are shown by place and first line only, to keep this review within GitHub's size limit.`,
    );
  });

  it("counts what does not fit even by place", () => {
    const many = Array.from({ length: 400 }, (_, i) =>
      at(i + 1, `⚠️ ${"x".repeat(150)}\n\n${"detail ".repeat(100)}`),
    );
    const note = formatOverflowNote(many, 5);
    expect(note.length).toBeLessThanOrEqual(30_000);
    expect(note).toMatch(/- …and \d+ more not shown/);
  });

  it("keeps the finding marker of a comment not shown at all, so it still holds back an approval", () => {
    // long judgements fill the note before the scanner findings, which a review caps at 40
    const judgements = Array.from({ length: 360 }, (_, i) =>
      at(i + 1, `⚠️ ${"x".repeat(150)}\n\n${"detail ".repeat(100)}`),
    );
    const findings = Array.from({ length: 40 }, (_, i) =>
      at(
        1000 + i,
        `🚨 finding ${i}\n\n${renderCommentMarker({ kind: "finding", key: `trivy|R|dir|aws_s3_bucket.b${i}`, proven: false })}`,
      ),
    );
    const note = formatOverflowNote([...judgements, ...findings], 5);
    expect(note.length).toBeLessThanOrEqual(30_000);
    expect(note).toMatch(/- …and \d+ more not shown/);
    expect(findingKeysIn(note)).toHaveLength(40);
  });
});

describe("foldedFindingsStillIntroduced", () => {
  const finding = (line: number, rule: string) => ({
    concern: buildConcern({
      source: "trivy",
      rule,
      file: "main.tf",
      line,
      severity: "high",
      category: "security",
      evidence: "e",
      remediation_hint: null,
    }),
    address: `aws_s3_bucket.b${line}`,
  });
  const a = finding(1, "AVD-AWS-0088");
  const b = finding(5, "AVD-AWS-0089");
  const delta: GateDelta = {
    baseSha: "b".repeat(40),
    headSha: "h".repeat(40),
    introduced: [a, b],
    resolved: [],
    unchanged: [],
  };
  const folded = (...keys: string[]) =>
    `> ℹ️ review\n\n${keys.map((key) => renderCommentMarker({ kind: "finding", key, proven: false })).join("\n")}`;
  const bot = { login: "github-actions[bot]", type: "Bot" };

  it("names a finding an earlier review folded that this head still introduces", () => {
    const reviews = [{ user: bot, body: folded(findingKey(a), "trivy|gone|x|y") }];
    expect(foldedFindingsStillIntroduced({ reviews, delta, dismissed: [] })).toEqual([a]);
  });

  it("lets a dismissal in this review account for it", () => {
    const reviews = [{ user: bot, body: folded(findingKey(a)) }];
    const dismissed = [{ finding_id: a.concern.id, reason: "fixture" }];
    expect(foldedFindingsStillIntroduced({ reviews, delta, dismissed })).toEqual([]);
  });

  it("reads markers only from the engine's own reviews", () => {
    const reviews = [
      { user: { login: "someone", type: "User" }, body: folded(findingKey(a)) },
      { user: null, body: folded(findingKey(b)) },
      { user: bot, body: null },
    ];
    expect(foldedFindingsStillIntroduced({ reviews, delta, dismissed: [] })).toEqual([]);
  });
});
