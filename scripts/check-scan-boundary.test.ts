// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";
import {
  checkScanBoundary,
  type ImportGraph,
  loadImportGraph,
  readConfig,
  type ScanBoundaryConfig,
} from "./check-scan-boundary.ts";

const graph: ImportGraph = {
  "src/scan/seed.ts": ["src/scan/helper.ts", "src/agent/tool.ts"],
  "src/scan/helper.ts": ["src/agent/prompt.ts"],
  "src/agent/tool.ts": ["src/agent/deep.ts", "src/onlyViaAgent.ts"],
  "src/agent/prompt.ts": [],
  "src/agent/deep.ts": [],
  "src/onlyViaAgent.ts": [],
};

const config: ScanBoundaryConfig = {
  seeds: ["src/scan/seed.ts"],
  agentRules: ["src/agent/"],
  agent: ["src/agent/prompt.ts", "src/agent/tool.ts"],
  allowedEdges: [
    "src/scan/helper.ts -> src/agent/prompt.ts",
    "src/scan/seed.ts -> src/agent/tool.ts",
  ],
};

describe("checkScanBoundary", () => {
  it("passes when every edge is allowed, and does not walk through agent files", () => {
    const result = checkScanBoundary(graph, config);
    expect(result.problems).toEqual([]);
    expect(result.scan).toEqual(["src/scan/helper.ts", "src/scan/seed.ts"]);
    expect(result.edges).toEqual(config.allowedEdges);
  });

  it("fails on a new edge from scan code into agent code", () => {
    const planted = {
      ...graph,
      "src/scan/helper.ts": ["src/agent/prompt.ts", "src/agent/tool.ts"],
    };
    expect(checkScanBoundary(planted, config).problems).toEqual([
      "new edge from scan code into agent code: src/scan/helper.ts -> src/agent/tool.ts",
    ]);
  });

  it("fails on an edge into an agent file the list does not name yet", () => {
    const planted = {
      ...graph,
      "src/scan/helper.ts": ["src/agent/prompt.ts", "src/agent/deep.ts"],
    };
    expect(checkScanBoundary(planted, config).problems).toEqual([
      "new edge from scan code into agent code: src/scan/helper.ts -> src/agent/deep.ts",
      'agent file reached but not listed in "agent": src/agent/deep.ts',
    ]);
  });

  it("fails on an allowed edge that no longer exists, and on an agent file nothing imports", () => {
    const cut = { ...graph, "src/scan/helper.ts": [] };
    expect(checkScanBoundary(cut, config).problems).toEqual([
      "allowed edge no longer exists, remove it: src/scan/helper.ts -> src/agent/prompt.ts",
      "agent file no longer imported by scan code, remove it: src/agent/prompt.ts",
    ]);
  });

  it("fails on a missing seed and on an agent entry no rule explains", () => {
    const problems = checkScanBoundary(graph, {
      ...config,
      seeds: [...config.seeds, "src/scan/gone.ts"],
      agent: [...config.agent, "src/scan/helper.ts"],
    }).problems;
    expect(problems).toContain("seed src/scan/gone.ts is not in the import graph");
    expect(problems).toContain('agent file matches no entry of "agentRules": src/scan/helper.ts');
  });
});

describe("the committed scan boundary", () => {
  it("matches the real import graph", async () => {
    const committed = readConfig();
    const result = checkScanBoundary(await loadImportGraph(committed.seeds), committed);
    expect(result.problems).toEqual([]);
    expect(result.edges).toEqual(committed.allowedEdges);
  });
});
