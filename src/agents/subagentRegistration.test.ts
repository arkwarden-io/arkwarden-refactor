import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const claudeSource = readFileSync(join(__dirname, "claude.ts"), "utf-8");
const opencodeSharedSource = readFileSync(join(__dirname, "opencodeShared.ts"), "utf-8");
const opencodeSource = readFileSync(join(__dirname, "opencode.ts"), "utf-8");

/**
 * The Claude Code `--agents` JSON and OpenCode `agent` config block are the
 * only places where per-subagent model overrides take effect. They're built
 * by string-only helpers we don't export, so this test reads the source and
 * asserts the literal model strings + agent names are wired in. A regression
 * here means the next review run silently runs lenses on Opus instead of
 * Sonnet.
 */
describe("subagent registration source asserts", () => {
  describe("claude.ts buildAgentsJson", () => {
    it("registers review with sonnet model (on the direct-API route)", () => {
      // the reviewer block is present…
      expect(claudeSource).toMatch(/\[REVIEWER_AGENT_NAME\]:\s*\{/s);
      // …and the sonnet override is wired for the non-Bedrock/Vertex route (it's
      // conditionally spread so the bare id can't be sent to a provider that
      // would reject it — see buildAgentsJson).
      expect(claudeSource).toMatch(/model:\s*"claude-sonnet-5-5"/);
    });
    it("imports the reviewer name constant", () => {
      expect(claudeSource).toMatch(/REVIEWER_AGENT_NAME/);
    });
  });

  describe("opencodeShared.ts buildReviewerAgentConfig", () => {
    it("registers review with mode: subagent", () => {
      expect(opencodeSharedSource).toMatch(/\[REVIEWER_AGENT_NAME\]:[^}]*mode:\s*"subagent"/s);
    });
    it("uses deriveSubagentModels for the reviewer model override", () => {
      expect(opencodeSharedSource).toMatch(/deriveSubagentModels\(/);
      expect(opencodeSharedSource).toMatch(/overrides\.reviewer/);
    });
    it("v2 runner passes orchestrator model to buildReviewerAgentConfig", () => {
      expect(opencodeSource).toMatch(/buildReviewerAgentConfig\(model\)/);
    });
  });
});
