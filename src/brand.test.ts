import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { REVIEWER_AGENT_NAME } from "#app/agents/reviewer";
import {
  COMMENT_COMMAND,
  CONFIG_FILE,
  CONFIG_FILE_JSON,
  COST_FILE,
  ENV_PREFIX,
  EVIDENCE_FILE,
  EVIDENCE_SIG_FILE,
  OSCAL_FILE,
  PRODUCT_NAME,
  PRODUCT_SLUG,
  SARIF_FILE,
  TOKEN_PREFIX,
  TOOL_NAME,
  VEX_FILE,
} from "#app/brand";

// Old-brand fragments are assembled from pieces so this file never trips its
// own scans.
const OLD_NAME = ["infra", "mend"].join("");
const OLD_TOKEN = ["im", "nd_"].join("");
const AGENT_NAME_RE = /loupe/;

const trackedFiles = (): string[] =>
  execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
    .split("\0")
    .filter(Boolean);

const isTextFile = (content: Buffer): boolean => !content.includes(0);

/** Rough comment stripper — good enough to keep prose mentions out of scans. */
const stripComments = (src: string): string =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "")
    .replace(/([^:"'`])\/\/[^\n]*/g, "$1");

describe("brand constants", () => {
  it("pins the brand values (a rebrand edits src/brand.ts, action.yml, and this pin)", () => {
    expect(PRODUCT_NAME).toBe("Infraweaver");
    expect(PRODUCT_SLUG).toBe("infraweaver");
    expect(COMMENT_COMMAND).toBe("@infraweaver");
    // Emitted artifacts (SARIF `driver.name`, SBOM/VEX component, evidence
    // `tool.name`) carry the lowercase wordmark, not the display name.
    expect(TOOL_NAME).toBe(PRODUCT_SLUG);
    expect(TOKEN_PREFIX).toBe("tmnd_");
    expect(ENV_PREFIX).toBe("INFRAWEAVER_");
    expect(CONFIG_FILE).toBe(".infraweaver.yml");
    expect(CONFIG_FILE_JSON).toBe(".infraweaver.json");
    expect(EVIDENCE_FILE).toBe("infraweaver-evidence.json");
    expect(EVIDENCE_SIG_FILE).toBe("infraweaver-evidence.json.sig");
    expect(SARIF_FILE).toBe("infraweaver.sarif");
    expect(VEX_FILE).toBe("infraweaver-vex.cdx.json");
    expect(OSCAL_FILE).toBe("infraweaver-oscal.json");
    // Not brand-prefixed on purpose: `cost.md` is a conventional repo artifact
    // name developers expect at a glance, like README.md.
    expect(COST_FILE).toBe("cost.md");
  });

  it("keeps every trace of the previous brand out of the tree", () => {
    const offenders: string[] = [];
    for (const file of trackedFiles()) {
      const raw = readFileSync(file);
      if (!isTextFile(raw)) continue;
      const text = raw.toString("utf8").toLowerCase();
      if (text.includes(OLD_NAME) || text.includes(OLD_TOKEN))
        offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("confines the reviewer agent name to its definition in reviewer.ts", () => {
    // Renaming the reviewer agent must stay a one-line change: no other source
    // file may embed the literal in executable code (comments are fine).
    const offenders: string[] = [];
    for (const file of trackedFiles()) {
      if (!file.startsWith("src/") || !file.endsWith(".ts")) continue;
      if (file === "src/agents/reviewer.ts" || file === "src/brand.test.ts")
        continue;
      const code = stripComments(readFileSync(file, "utf8"));
      if (AGENT_NAME_RE.test(code)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("keeps action.yml (static YAML, cannot import) in sync with brand.ts", () => {
    const actionYml = readFileSync("action.yml", "utf8");
    expect(actionYml).toContain(`name: "${PRODUCT_NAME} Action"`);
    expect(actionYml).toContain(`author: "${PRODUCT_NAME}"`);
    expect(actionYml).toContain(`${COMMENT_COMMAND} fix`);
  });

  it("routes the display name through PRODUCT_NAME in non-test source", () => {
    // Identifiers like `InfraweaverConfig` are fine (mechanical rename); what
    // this bans is the display word appearing standalone (strings, prose) in
    // executable code outside brand.ts.
    const allowed = new Set<string>(["src/brand.ts"]);
    const displayWord = /(?<![A-Za-z0-9_])Infraweaver(?![A-Za-z0-9_])/;
    const offenders: string[] = [];
    for (const file of trackedFiles()) {
      if (!file.startsWith("src/") || !file.endsWith(".ts")) continue;
      if (file.endsWith(".test.ts") || allowed.has(file)) continue;
      const code = stripComments(readFileSync(file, "utf8"));
      if (displayWord.test(code)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("exposes the reviewer agent name as a constant", () => {
    expect(REVIEWER_AGENT_NAME.length).toBeGreaterThan(0);
    expect(REVIEWER_AGENT_NAME).toBe(REVIEWER_AGENT_NAME.toLowerCase());
  });
});
