import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  CLI_BIN,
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

const trackedFiles = (): string[] =>
  execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);

/** Rough comment stripper — good enough to keep prose mentions out of scans. */
const stripComments = (src: string): string =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "")
    .replace(/([^:"'`])\/\/[^\n]*/g, "$1");

describe("brand constants", () => {
  it("pins the brand values (a rebrand edits src/brand.ts, action.yml, and this pin)", () => {
    expect(PRODUCT_NAME).toBe("ArkWarden");
    expect(PRODUCT_SLUG).toBe("arkwarden");
    expect(COMMENT_COMMAND).toBe("@arkwarden");
    expect(CLI_BIN).toBe("arkwarden-refactor");
    // Emitted artifacts (SARIF `driver.name`, SBOM/VEX component, evidence
    // `tool.name`) carry the lowercase wordmark, not the display name.
    expect(TOOL_NAME).toBe(PRODUCT_SLUG);
    expect(TOKEN_PREFIX).toBe("akw_");
    expect(ENV_PREFIX).toBe("ARKWARDEN_");
    expect(CONFIG_FILE).toBe(".arkwarden.yml");
    expect(CONFIG_FILE_JSON).toBe(".arkwarden.json");
    expect(EVIDENCE_FILE).toBe("arkwarden-evidence.json");
    expect(EVIDENCE_SIG_FILE).toBe("arkwarden-evidence.json.sig");
    expect(SARIF_FILE).toBe("arkwarden.sarif");
    expect(VEX_FILE).toBe("arkwarden-vex.cdx.json");
    expect(OSCAL_FILE).toBe("arkwarden-oscal.json");
    // Not brand-prefixed on purpose: `cost.md` is a conventional repo artifact
    // name developers expect at a glance, like README.md.
    expect(COST_FILE).toBe("cost.md");
  });

  it("keeps action.yml (static YAML, cannot import) in sync with brand.ts", () => {
    const actionYml = readFileSync("action.yml", "utf8");
    expect(actionYml).toContain(`name: "${PRODUCT_NAME} Refactor"`);
    expect(actionYml).toContain(`author: "${PRODUCT_NAME}"`);
    expect(actionYml).toContain(`${COMMENT_COMMAND} fix`);
  });

  it("routes the display name through PRODUCT_NAME in non-test source", () => {
    // Identifiers like `ArkwardenConfig` are fine (mechanical rename); what
    // this bans is the display word appearing standalone (strings, prose) in
    // executable code outside brand.ts.
    const allowed = new Set<string>(["src/brand.ts"]);
    const displayWord = /(?<![A-Za-z0-9_])ArkWarden(?![A-Za-z0-9_])/;
    const offenders: string[] = [];
    for (const file of trackedFiles()) {
      if (!file.startsWith("src/") || !file.endsWith(".ts")) continue;
      if (file.endsWith(".test.ts") || allowed.has(file)) continue;
      const code = stripComments(readFileSync(file, "utf8"));
      if (displayWord.test(code)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});
