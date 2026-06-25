import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildClaudePretoolGateSource,
  CLAUDE_CODE_AGENT_ID_VERIFIED_VERSION,
} from "#app/agents/claudePretoolGate";
import { buildOpencodeSubagentGateSource } from "#app/agents/opencodePlugin";

// Tripwire for the subagent gate's load-bearing assumption: claude-code
// populates `agent_id` in the PreToolUse hook payload for subagent tool calls
// (the gate fails OPEN for subagents otherwise). claude-code ships as a native
// binary, so we can't assert the behavior statically — instead we pin the
// verified version and fail CI on any bump, forcing a human to re-verify
// `createBaseHookInput` before updating the pin + the constant together.
describe("subagent gate ↔ claude-code agent_id contract", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf-8")) as {
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
  };

  it("pinned @anthropic-ai/claude-code matches the verified version", () => {
    const pinned =
      pkg.devDependencies?.["@anthropic-ai/claude-code"] ??
      pkg.dependencies?.["@anthropic-ai/claude-code"];
    expect(
      pinned,
      "claude-code was bumped: re-verify that subagent tool calls still populate " +
        "`agent_id` in the PreToolUse hook (createBaseHookInput) BEFORE updating " +
        "CLAUDE_CODE_AGENT_ID_VERIFIED_VERSION — the subagent gate fails OPEN otherwise.",
    ).toBe(CLAUDE_CODE_AGENT_ID_VERIFIED_VERSION);
  });
});

// Both gate sources embed the per-run deny set (derived from each tool's
// `mutates` flag) verbatim, rather than a hand-maintained list compiled into the
// source. These lock the embedding so a derivation change can't silently produce
// a gate with the wrong deny set.
describe("subagent gate source generation", () => {
  const DENIED = ["push_branch", "checkout_pr", "report_progress"];

  it("embeds exactly the passed deny set into the claude PreToolUse hook source", () => {
    const src = buildClaudePretoolGateSource(DENIED);
    expect(src).toContain(`new Set(${JSON.stringify(DENIED)})`);
    // still keys off agent_id (the subagent discriminator) and blocks with exit 2
    expect(src).toContain("agent_id");
    expect(src).toContain("process.exit(2)");
  });

  it("embeds exactly the passed deny set into the opencode plugin source", () => {
    const src = buildOpencodeSubagentGateSource(DENIED);
    expect(src).toContain(`new Set(${JSON.stringify(DENIED)})`);
    // gate keys off the first-seen orchestrator session and throws on a denied call
    expect(src).toContain("orchestratorSessionID");
    expect(src).toContain("tool.execute.before");
  });

  it("reflects the deny set verbatim — no stale tool names are hardcoded", () => {
    const empty = buildClaudePretoolGateSource([]);
    expect(empty).toContain("new Set([])");
    // an empty deny set must not smuggle in any real tool name
    expect(empty).not.toMatch(/new Set\(\[[^\]]*(push_branch|checkout_pr)/);
  });
});