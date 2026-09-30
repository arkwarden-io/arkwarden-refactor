/**
 * The guard that makes `MODE_SCOPED_TOOLS` safe to withhold against.
 *
 * Withholding a tool from a pinned mode is only sound if the mode never needed
 * it. A mode's prompt is the machine-readable statement of what it expects to
 * call — every tool it names goes through `formatMcpToolRef` — so the mapping is
 * RE-DERIVED here from the prompts and compared against the hand-written map.
 * A mode that names a tool the map would withhold fails this test, which is the
 * failure mode that breaks a run; the reverse (a tool scoped to more modes than
 * name it) is allowed, because over-advertising only costs tokens.
 *
 * This is the same shape as the `mutates` → `subagentDeniedToolNames` derivation:
 * the list that matters is computed, not maintained.
 */
import { describe, expect, it } from "vitest";
import { formatMcpToolRef } from "#app/external";
import {
  MODE_SCOPED_TOOLS,
  REVIEW_MODES,
  REVIEW_WITHHELD_TOOLS,
  toolsForMode,
} from "#app/mcp/shared";
import { computeModes } from "#app/modes";

/**
 * Every mode, with the bare tool names its prompt references. Derived for BOTH
 * harnesses: the tool ref format differs per agent, so a prompt could name a
 * tool in one dialect that the other's derivation would miss.
 */
function modeToolReferences(): { mode: string; tools: string[] }[] {
  const scoped = Object.keys(MODE_SCOPED_TOOLS);
  const byMode = new Map<string, Set<string>>();
  for (const agentId of ["claude", "opencode"] as const) {
    for (const mode of computeModes(agentId)) {
      const prompt = mode.prompt ?? "";
      const tools = byMode.get(mode.name) ?? new Set<string>();
      for (const name of scoped) {
        if (prompt.includes(formatMcpToolRef(agentId, name))) tools.add(name);
      }
      byMode.set(mode.name, tools);
    }
  }
  return [...byMode].map(([mode, tools]) => ({ mode, tools: [...tools] }));
}

describe("MODE_SCOPED_TOOLS", () => {
  it("actually derives references (an empty derivation would pass every check below)", () => {
    const derived = modeToolReferences();
    expect(derived.length).toBeGreaterThan(15);
    expect(derived.every((m) => m.mode.length > 0)).toBe(true);
    // Every scoped tool must be named by at least one mode prompt. A tool no
    // prompt mentions cannot be validated by this file, so it does not belong
    // in the map — leave it advertised everywhere instead.
    const named = new Set(derived.flatMap((m) => m.tools));
    expect([...Object.keys(MODE_SCOPED_TOOLS)].filter((t) => !named.has(t))).toEqual([]);
  });

  it("never withholds a tool the mode's own prompt tells the agent to call", () => {
    const offenders: string[] = [];
    for (const { mode, tools } of modeToolReferences()) {
      // the advertised set for this mode, using the same filter the server uses
      const advertised = new Set(
        toolsForMode(
          Object.keys(MODE_SCOPED_TOOLS).map((name) => ({ name })),
          mode,
        ).map((t) => t.name),
      );
      for (const tool of tools) {
        if (!advertised.has(tool)) offenders.push(`${mode} names ${tool} but it is withheld`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("scopes every entry to at least one real mode name", () => {
    const realModes = new Set(computeModes("claude").map((m) => m.name));
    const unknown: string[] = [];
    for (const [tool, modes] of Object.entries(MODE_SCOPED_TOOLS)) {
      if (modes.length === 0) unknown.push(`${tool} is scoped to no mode at all`);
      for (const mode of modes) {
        if (!realModes.has(mode)) unknown.push(`${tool} names unknown mode "${mode}"`);
      }
    }
    expect(unknown).toEqual([]);
  });

  it("advertises every tool the refactor push gate tells a refactoring mode to call", () => {
    // The gate's error names these; the prompts need not (RemediateAndRefactor
    // defers to the Refactor flow), so the prompt-derived check above misses them.
    const all = Object.keys(MODE_SCOPED_TOOLS).map((name) => ({ name }));
    for (const mode of ["Refactor", "RemediateAndRefactor"]) {
      const advertised = toolsForMode(all, mode).map((t) => t.name);
      expect(advertised, mode).toEqual(
        expect.arrayContaining(["terraform_equivalence_check", "terraform_emit_evidence"]),
      );
    }
  });

  it("withholds nothing when the run has no pinned mode", () => {
    const all = Object.keys(MODE_SCOPED_TOOLS).map((name) => ({ name }));
    expect(toolsForMode(all, undefined)).toHaveLength(all.length);
  });
});

describe("REVIEW_WITHHELD_TOOLS", () => {
  const modes = computeModes("claude");

  it("names only real, read-only modes", () => {
    for (const name of REVIEW_MODES) {
      const mode = modes.find((m) => m.name === name);
      expect(mode, name).toBeDefined();
      expect(mode?.nonCommitting, name).toBe(true);
    }
  });

  it("never withholds a tool a review mode's own prompt tells the agent to call", () => {
    const offenders: string[] = [];
    for (const agentId of ["claude", "opencode"] as const) {
      for (const mode of computeModes(agentId)) {
        if (!REVIEW_MODES.has(mode.name)) continue;
        for (const tool of REVIEW_WITHHELD_TOOLS) {
          // a ref followed by a name character is a longer tool (create_pull_request_review)
          const ref = formatMcpToolRef(agentId, tool);
          const prompt = mode.prompt ?? "";
          let named = false;
          for (let i = prompt.indexOf(ref); i !== -1; i = prompt.indexOf(ref, i + 1)) {
            if (!/\w/.test(prompt[i + ref.length] ?? "")) named = true;
          }
          if (named) {
            offenders.push(`${mode.name} names ${tool}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("withholds them from a pinned review mode only", () => {
    const all = [...REVIEW_WITHHELD_TOOLS].map((name) => ({ name }));
    expect(toolsForMode(all, "TerraformCodeReview")).toEqual([]);
    expect(toolsForMode(all, "Remediate")).toHaveLength(all.length);
  });
});
