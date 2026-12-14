// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";
import {
  checkScanBoundary,
  type ImportGraph,
  importedFiles,
  importUses,
  loadImportGraph,
  readConfig,
  readSources,
  type ScanBoundaryConfig,
  scanFileOfTest,
  sourceFiles,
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

describe("the scan's public API", () => {
  const apiGraph: ImportGraph = {
    "src/scan/index.ts": ["src/scan/helper.ts", "src/util/log.ts", "src/sandbox/run.ts"],
    "src/scan/helper.ts": ["src/util/log.ts", "src/sandbox/run.ts"],
    "src/util/log.ts": [],
    "src/sandbox/run.ts": [],
  };
  const apiConfig: ScanBoundaryConfig = {
    seeds: ["src/scan/index.ts"],
    agentRules: ["src/agent/"],
    agent: [],
    allowedEdges: [],
    shared: ["src/util/log.ts"],
    sandbox: ["src/sandbox/run.ts"],
  };
  // an agent file that uses the shared and sandbox exemptions, so a case about something else
  // does not also report them unused
  const exemptUser = {
    "src/agent/exempt.ts":
      'import { log } from "#app/util/log";\nimport { run } from "#app/sandbox/run";',
  };
  const noExemptions: ScanBoundaryConfig = { ...apiConfig, shared: [], sandbox: [] };
  const problemsOf = (sources: Record<string, string>, config = apiConfig) =>
    checkScanBoundary(apiGraph, config, { ...exemptUser, ...sources }).problems;

  it("passes an agent file that reaches scan code through the index, shared helpers and the sandbox", () => {
    const sources = {
      "src/agent/user.ts": [
        'import { scan } from "#app/scan/index";',
        'import type { Scan } from "../scan/index.ts";',
        'import { log } from "#app/util/log";',
        'import { run } from "#app/sandbox/run";',
        'import { other } from "#app/agent/other";',
        'const m = await import("#app/scan/index");',
      ].join("\n"),
    };
    const result = checkScanBoundary(apiGraph, apiConfig, sources);
    expect(result.problems).toEqual([]);
    expect(result.agentFiles).toEqual(["src/agent/user.ts"]);
  });

  it("holds every file outside the scan code to the index, not only a listed one", () => {
    for (const file of ["src/agent/user.ts", "src/other/elsewhere.ts", "src/cli.ts"]) {
      expect(problemsOf({ [file]: 'import { helper } from "#app/scan/helper";' })).toEqual([
        `${file} imports scan code around src/scan/index.ts: src/scan/helper.ts`,
      ]);
    }
  });

  it("fails on an import around the index, type-only, relative, dynamic and re-exports included", () => {
    for (const line of [
      'import { helper } from "#app/scan/helper";',
      'import type { Helper } from "#app/scan/helper";',
      'export { helper } from "#app/scan/helper";',
      'import { helper } from "../scan/helper.ts";',
      'const m = await import("#app/scan/helper");',
      'type H = typeof import("#app/scan/helper");',
    ]) {
      expect(problemsOf({ "src/agent/user.ts": line }), line).toEqual([
        "src/agent/user.ts imports scan code around src/scan/index.ts: src/scan/helper.ts",
      ]);
    }
  });

  it("holds an agent test to the index, its mocks included", () => {
    for (const line of [
      'import { helper } from "#app/scan/helper";',
      'vi.mock("#app/scan/helper", () => ({}));',
      'vi.doMock("#app/scan/helper", () => ({}));',
      'const real = await vi.importActual("#app/scan/helper");',
      'vi.mock("#app/scan/index", async (o) => ({ ...(await o<typeof import("#app/scan/helper")>()) }));',
    ]) {
      const test = ['import { tool } from "#app/agent/tool";', line].join("\n");
      expect(problemsOf({ "src/agent/tool.test.ts": test }), line).toEqual([
        "src/agent/tool.test.ts imports scan code around src/scan/index.ts: src/scan/helper.ts",
      ]);
    }
  });

  it("lets an agent test mock the index instead", () => {
    const test = [
      'import { tool } from "#app/agent/tool";',
      'import { helper } from "#app/scan/index";',
      'vi.mock("#app/scan/index", async (importOriginal) => ({',
      '  ...(await importOriginal<typeof import("#app/scan/index")>()),',
      "  helper: vi.fn(),",
      "}));",
    ].join("\n");
    expect(problemsOf({ "src/agent/tool.test.ts": test })).toEqual([]);
  });

  it("leaves the tests of scan code alone: beside a scan file, or importing scan code only", () => {
    const deep = 'import { helper } from "#app/scan/helper";\nvi.mock("#app/scan/helper");';
    expect(
      problemsOf({
        "src/scan/helper.test.ts": deep,
        "src/scan/helperBehaviour.test.ts": `${deep}\nimport data from "./__fixtures__/a.json";`,
      }),
    ).toEqual([]);
    expect(
      checkScanBoundary(apiGraph, apiConfig, { "src/scan/helperBehaviour.test.ts": deep })
        .agentFiles,
    ).toEqual([]);
  });

  it("lets a listed agent test mock a scan module, but still not import it", () => {
    const config = {
      ...apiConfig,
      allowedAgentMocks: ["src/agent/tool.test.ts -> src/scan/helper.ts"],
    };
    const mock = [
      'import { tool } from "#app/agent/tool";',
      'import { helper } from "#app/scan/index";',
      'vi.mock("#app/scan/helper", async (importOriginal) => ({',
      '  ...(await importOriginal<typeof import("#app/scan/helper")>()),',
      "}));",
      'const actual = await vi.importActual<typeof import("#app/scan/helper")>("#app/scan/helper");',
    ].join("\n");
    expect(problemsOf({ "src/agent/tool.test.ts": mock }, config)).toEqual([]);
    expect(
      problemsOf(
        { "src/agent/tool.test.ts": `${mock}\nimport { other } from "#app/scan/helper";` },
        config,
      ),
    ).toEqual([
      "src/agent/tool.test.ts imports scan code around src/scan/index.ts: src/scan/helper.ts",
    ]);
  });

  it("fails on an allowed agent mock that no longer exists", () => {
    const config = {
      ...apiConfig,
      allowedAgentMocks: ["src/agent/tool.test.ts -> src/scan/helper.ts"],
    };
    expect(
      problemsOf(
        {
          "src/agent/tool.test.ts":
            'import { tool } from "#app/agent/tool";\nvi.mock("#app/scan/index");',
        },
        config,
      ),
    ).toEqual([
      "allowed agent mock no longer exists, remove it: src/agent/tool.test.ts -> src/scan/helper.ts",
    ]);
  });

  it("fails on a shared or sandbox file that is not scan code", () => {
    expect(
      checkScanBoundary(
        apiGraph,
        { ...apiConfig, shared: ["src/util/gone.ts"], sandbox: ["src/sandbox/gone.ts"] },
        {},
      ).problems,
    ).toEqual([
      "shared file is not scan code, remove it: src/util/gone.ts",
      "sandbox file is not scan code, remove it: src/sandbox/gone.ts",
    ]);
  });

  it("fails on a shared or sandbox file that no agent file imports directly", () => {
    // the exemption lets agent code import the file around the index: one nothing needs is a
    // hole kept open for nothing
    expect(
      checkScanBoundary(apiGraph, apiConfig, {
        "src/agent/user.ts": 'import { scan } from "#app/scan/index";',
      }).problems,
    ).toEqual([
      "shared file no agent file imports, remove it: src/util/log.ts",
      "sandbox file no agent file imports, remove it: src/sandbox/run.ts",
    ]);
    // scan code importing it does not count, a type-only import or a mock by agent code does
    expect(
      checkScanBoundary(apiGraph, apiConfig, {
        "src/scan/helper.ts": 'import { log } from "#app/util/log";',
        "src/agent/user.ts": 'import type { Log } from "#app/util/log";',
        "src/agent/user.test.ts":
          'import { tool } from "#app/agent/tool";\nvi.mock("#app/sandbox/run", () => ({}));',
      }).problems,
    ).toEqual([]);
  });

  it("holds the files under test/ to the index like agent tests, helpers included", () => {
    for (const file of ["test/harness/runner.ts", "test/eval/run.test.ts"]) {
      const source = [
        'import { tool } from "#app/agent/tool";',
        'import { helper } from "../../src/scan/helper.ts";',
      ].join("\n");
      expect(problemsOf({ [file]: source }), file).toEqual([
        `${file} imports scan code around src/scan/index.ts: src/scan/helper.ts`,
      ]);
      const through = [
        'import { tool } from "#app/agent/tool";',
        'import { helper } from "#app/scan/index";',
        'import { fixture } from "./fixtures.ts";',
      ].join("\n");
      const result = checkScanBoundary(apiGraph, noExemptions, { [file]: through });
      expect(result.problems).toEqual([]);
      expect(result.agentFiles).toEqual([file]);
    }
  });

  it("leaves a file under test/ alone that reaches scan code only, a helper as well as a test", () => {
    const only = [
      'import { helper } from "#app/scan/helper";',
      'import type { Seed } from "../../src/scan/index.ts";',
      'import { fixture } from "./fixtures.ts";',
    ].join("\n");
    const sources = { "test/eval/harness.ts": only, "test/eval/accuracy.test.ts": only };
    const result = checkScanBoundary(apiGraph, noExemptions, sources);
    expect(result.problems).toEqual([]);
    expect(result.agentFiles).toEqual([]);
  });

  it("holds a helper under test/ to the index once agent code imports it", () => {
    const helper = 'import { helper } from "#app/scan/helper";';
    const user = ['import { tool } from "#app/agent/tool";', 'import { h } from "./contract.ts";'];
    expect(
      problemsOf({
        "test/harness/contract.ts": helper,
        "test/harness/run.test.ts": user.join("\n"),
      }),
    ).toEqual([
      "test/harness/contract.ts imports scan code around src/scan/index.ts: src/scan/helper.ts",
    ]);
    const chained = {
      "test/harness/contract.ts": 'import { deeper } from "./deeper.ts";',
      "test/harness/deeper.ts": helper,
      "test/harness/run.test.ts": user.join("\n"),
    };
    expect(problemsOf(chained)).toEqual([
      "test/harness/deeper.ts imports scan code around src/scan/index.ts: src/scan/helper.ts",
    ]);
  });

  it("leaves a test alone that reaches scan code only through its helpers", () => {
    const sources = {
      "test/eval/harness.ts": 'import { helper } from "#app/scan/helper";',
      "test/eval/accuracy.test.ts": 'import { capture } from "./harness.ts";',
    };
    const result = checkScanBoundary(apiGraph, noExemptions, sources);
    expect(result.problems).toEqual([]);
    expect(result.agentFiles).toEqual([]);
  });

  it("fails on a JavaScript extension, a template literal, require and vi.importMock", () => {
    for (const line of [
      'import { helper } from "../scan/helper.js";',
      "const m = await import(`#app/scan/helper`);",
      "vi.mock(`../scan/helper.ts`);",
      'const m = require("../scan/helper.ts");',
      'const m = await vi.importMock("#app/scan/helper");',
    ]) {
      const test = ['import { tool } from "#app/agent/tool";', line].join("\n");
      expect(problemsOf({ "src/agent/tool.test.ts": test }), line).toEqual([
        "src/agent/tool.test.ts imports scan code around src/scan/index.ts: src/scan/helper.ts",
      ]);
    }
  });

  it("lets a listed test under test/ mock a scan module", () => {
    const config = {
      ...apiConfig,
      allowedAgentMocks: ["test/harness/run.test.ts -> src/scan/helper.ts"],
    };
    const mock = ['import { tool } from "#app/agent/tool";', 'vi.mock("#app/scan/helper");'].join(
      "\n",
    );
    expect(problemsOf({ "test/harness/run.test.ts": mock }, config)).toEqual([]);
  });

  it("tells a mock from an import", () => {
    expect(
      importUses(
        "src/agent/x.test.ts",
        [
          'import { a } from "#app/a";',
          'vi.mock("#app/b", async (importOriginal) => ({',
          '  ...(await importOriginal<typeof import("#app/c")>()),',
          "}));",
          'const d = await vi.importActual<typeof import("#app/d")>("#app/e");',
          'type F = typeof import("#app/f");',
          'const g = await import("#app/g");',
          'vi.doMock("../h");',
        ].join("\n"),
      ),
    ).toEqual([
      { file: "src/a.ts", mock: false },
      { file: "src/b.ts", mock: true },
      { file: "src/c.ts", mock: true },
      { file: "src/d.ts", mock: true },
      { file: "src/e.ts", mock: true },
      { file: "src/f.ts", mock: false },
      { file: "src/g.ts", mock: false },
      { file: "src/h.ts", mock: true },
    ]);
  });

  it("reads mocked and actual-imported modules, and keeps a JSON extension", () => {
    expect(
      importedFiles(
        "src/scan/x.test.ts",
        'vi.mock("#app/a");\nvi.doMock("../b");\nawait vi.importActual("#app/c");\nimport d from "./d.json";',
      ),
    ).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/scan/d.json"]);
  });

  it("resolves the modes barrel and relative specifiers like the imports map", () => {
    expect(
      importedFiles(
        "src/mcp/terraform/tools/x.ts",
        'import { modes } from "#app/modes";\nimport { y } from "./y.ts";\nimport { z } from "../z";\nimport { a } from "@arkwarden/core/retry";',
      ),
    ).toEqual(["src/mcp/terraform/tools/y.ts", "src/mcp/terraform/z.ts", "src/modes/index.ts"]);
  });
});

describe("type-only imports from scan code", () => {
  const typeGraph: ImportGraph = {
    "src/scan/seed.ts": ["src/scan/helper.ts"],
    "src/scan/helper.ts": [],
  };
  const typeConfig: ScanBoundaryConfig = {
    seeds: ["src/scan/seed.ts"],
    agentRules: ["src/agent/"],
    agent: [],
    allowedEdges: [],
  };

  it("counts a type-only import of agent code as an edge, though esbuild drops it", () => {
    const sources = {
      "src/scan/seed.ts": 'import { helper } from "./helper.ts";',
      "src/scan/helper.ts": 'import type { Tool } from "#app/agent/tool";',
    };
    expect(checkScanBoundary(typeGraph, typeConfig, sources).problems).toEqual([
      "new edge from scan code into agent code: src/scan/helper.ts -> src/agent/tool.ts",
      'agent file reached but not listed in "agent": src/agent/tool.ts',
    ]);
  });

  it("counts a type-only import of any file outside the scan code, not only one agentRules names", () => {
    const sources = { "src/scan/helper.ts": 'import type { Payload } from "#app/run/payload";' };
    const result = checkScanBoundary(typeGraph, typeConfig, sources);
    expect(result.edges).toEqual(["src/scan/helper.ts -> src/run/payload.ts"]);
    expect(result.problems).toContain(
      "new edge from scan code into agent code: src/scan/helper.ts -> src/run/payload.ts",
    );
  });

  it("passes type-only imports of scan code, JSON beside it and packages", () => {
    const sources = {
      "src/scan/seed.ts": [
        'import type { Helper } from "#app/scan/helper";',
        'import data from "./data.json" with { type: "json" };',
        'import type { Static } from "arktype";',
      ].join("\n"),
    };
    const graph = {
      ...typeGraph,
      "src/scan/seed.ts": ["src/scan/helper.ts", "src/scan/data.json"],
    };
    expect(checkScanBoundary(graph, typeConfig, sources).problems).toEqual([]);
  });

  it("lets an allowed type-only edge pass, like a runtime one", () => {
    const sources = { "src/scan/helper.ts": 'import type { Tool } from "#app/agent/tool";' };
    const result = checkScanBoundary(
      typeGraph,
      {
        ...typeConfig,
        agent: ["src/agent/tool.ts"],
        allowedEdges: ["src/scan/helper.ts -> src/agent/tool.ts"],
      },
      sources,
    );
    expect(result.problems).toEqual([]);
  });
});

describe("the tests of scan code", () => {
  const testGraph: ImportGraph = {
    "src/scan/seed.ts": ["src/scan/helper.ts"],
    "src/scan/helper.ts": [],
  };
  const testConfig: ScanBoundaryConfig = {
    seeds: ["src/scan/seed.ts"],
    agentRules: ["src/agent/"],
    agent: [],
    allowedEdges: [],
  };
  const problemsOf = (sources: Record<string, string>, config = testConfig) =>
    checkScanBoundary(testGraph, config, sources).problems;

  it("passes a test that imports scan code, its fixtures and helpers outside src/", () => {
    const test = [
      'import { helper } from "#app/scan/helper";',
      'import report from "./__fixtures__/report.json" with { type: "json" };',
      'import { siblings } from "../../test/siblings.ts";',
      'vi.mock("#app/scan/seed", async (importOriginal) => ({',
      '  ...(await importOriginal<typeof import("#app/scan/seed")>()),',
      "}));",
    ].join("\n");
    expect(problemsOf({ "src/scan/helper.test.ts": test })).toEqual([]);
  });

  it("fails on a test of scan code that reaches agent code, however it names it", () => {
    for (const line of [
      'import { tool } from "#app/agent/tool";',
      'import type { Tool } from "#app/agent/tool";',
      'vi.mock("#app/agent/tool", () => ({}));',
      'vi.doMock("#app/agent/tool", () => ({}));',
      'const real = await vi.importActual<typeof import("#app/scan/helper")>("#app/agent/tool");',
      'type T = typeof import("#app/agent/tool");',
      'import { tool } from "../agent/tool.ts";',
    ]) {
      expect(problemsOf({ "src/scan/helper.test.ts": line }), line).toEqual([
        "a test of scan code imports agent code: src/scan/helper.test.ts -> src/agent/tool.ts",
      ]);
    }
  });

  it("checks every test beside a scan file, and no other", () => {
    const line = 'import { tool } from "#app/agent/tool";';
    expect(
      problemsOf({
        "src/scan/helper.network.test.ts": line,
        "src/scan/seed.test.ts": line,
        "src/agent/tool.test.ts": line,
        "src/scan/other.test.ts": line,
        "src/scan/helper.ts": "",
      }),
    ).toEqual([
      "a test of scan code imports agent code: src/scan/helper.network.test.ts -> src/agent/tool.ts",
      "a test of scan code imports agent code: src/scan/seed.test.ts -> src/agent/tool.ts",
    ]);
  });

  it("lets a listed exception pass, and fails on one that no longer exists", () => {
    const config = {
      ...testConfig,
      allowedTestEdges: [
        "src/scan/helper.test.ts -> src/agent/tool.ts",
        "src/scan/seed.test.ts -> src/agent/gone.ts",
      ],
    };
    expect(
      problemsOf(
        { "src/scan/helper.test.ts": 'import type { Tool } from "#app/agent/tool";' },
        config,
      ),
    ).toEqual([
      "allowed test edge no longer exists, remove it: src/scan/seed.test.ts -> src/agent/gone.ts",
    ]);
  });

  it("finds the scan file a test sits beside", () => {
    const scan = new Set(["src/scan/shell.ts", "src/scan/crosswalk.aws.json"]);
    expect(scanFileOfTest("src/scan/shell.test.ts", scan)).toBe("src/scan/shell.ts");
    expect(scanFileOfTest("src/scan/shell.network.test.ts", scan)).toBe("src/scan/shell.ts");
    expect(scanFileOfTest("src/scan/shell.a.b.test.ts", scan)).toBe("src/scan/shell.ts");
    expect(scanFileOfTest("src/scan/shellTool.test.ts", scan)).toBeUndefined();
    expect(scanFileOfTest("src/scan/crosswalk.test.ts", scan)).toBeUndefined();
    expect(scanFileOfTest("src/scan/shell.ts", scan)).toBeUndefined();
    expect(scanFileOfTest("src/scan.x/y.test.ts", new Set(["src/scan.ts"]))).toBeUndefined();
  });
});

describe("the committed scan boundary", () => {
  it("reads the files under test/ as well as src/", () => {
    const files = sourceFiles();
    expect(files).toContain("src/scan/index.ts");
    expect(files).toContain("test/harness/runner.ts");
    expect(files).toContain("test/fixtures/vendor/provenance.test.ts");
    expect(files.every((file) => file.endsWith(".ts"))).toBe(true);
  });

  it("matches the real import graph", async () => {
    const committed = readConfig();
    const result = checkScanBoundary(
      await loadImportGraph(committed.seeds),
      committed,
      readSources(sourceFiles()),
    );
    expect(result.problems).toEqual([]);
    expect(result.edges).toEqual(committed.allowedEdges);
    expect(result.testEdges).toEqual(committed.allowedTestEdges);
  });
});
