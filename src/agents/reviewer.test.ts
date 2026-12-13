import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { REVIEWER_AGENT_NAME, REVIEWER_SYSTEM_PROMPT } from "#app/agents/reviewer";
import { UNTRUSTED_DATA_NOTICE } from "#app/mcp/untrustedContent";

const AGENT_NAME_RE = /loupe/;

const trackedFiles = (): string[] =>
  execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);

/** Rough comment stripper — good enough to keep prose mentions out of scans. */
const stripComments = (src: string): string =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "")
    .replace(/([^:"'`])\/\/[^\n]*/g, "$1");

describe("brand constants", () => {
  it("confines the reviewer agent name to its definition in reviewer.ts", () => {
    // Renaming the reviewer agent must stay a one-line change: no other source
    // file may embed the literal in executable code (comments are fine).
    const offenders: string[] = [];
    for (const file of trackedFiles()) {
      if (!file.startsWith("src/") || !file.endsWith(".ts")) continue;
      if (file === "src/agents/reviewer.ts" || file === "src/agents/reviewer.test.ts") continue;
      const code = stripComments(readFileSync(file, "utf8"));
      if (AGENT_NAME_RE.test(code)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("exposes the reviewer agent name as a constant", () => {
    expect(REVIEWER_AGENT_NAME.length).toBeGreaterThan(0);
    expect(REVIEWER_AGENT_NAME).toBe(REVIEWER_AGENT_NAME.toLowerCase());
  });
});

/**
 * Framing COMPLETENESS.
 *
 * The reason `UNTRUSTED_DATA_NOTICE` is a shared constant at all is that it was
 * once written out inline in the reviewer prompt and nowhere else — "one channel
 * framed and the rest silent is not a boundary". That regression is invisible to
 * a test of the constant itself: any single channel can quietly drop it. The tool
 * channels are pinned where each tool is exercised (`tools.test.ts`,
 * `runScan.test.ts`, `ingestExternalFindings.test.ts`, `instructions.test.ts`);
 * this pins the prompt channel the fix originally came from.
 */
describe("UNTRUSTED_DATA_NOTICE reaches the reviewer subagent", () => {
  it("is stated in the reviewer system prompt", () => {
    expect(REVIEWER_SYSTEM_PROMPT).toContain(UNTRUSTED_DATA_NOTICE);
  });

  it("attributes it to the diff and repository files, not to some abstract 'input'", () => {
    // The notice is generic by design; the channel has to say WHICH text it
    // governs or a reviewer model has nothing to apply it to.
    expect(REVIEWER_SYSTEM_PROMPT).toMatch(
      /diff and repository files under review:[\s\S]*UNTRUSTED DATA/,
    );
  });
});
