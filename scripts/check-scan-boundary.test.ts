// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  adapterExports,
  checkScanBoundary,
  exportedDefinitions,
  packageJsonDependsOnScan,
  packageUses,
  readConfig,
  readSources,
  type ScanBoundaryConfig,
  type SourceTexts,
  sourceFiles,
} from "./check-scan-boundary.ts";

const ADAPTER = `// the adapter
export { evaluateGate, type Concern, buildSarifReport as sarif } from "@arkwarden/scan";
export type { RunResult } from "@arkwarden/scan/internal/types";
`;

const config: ScanBoundaryConfig = {
  moved: ["src/mcp/terraform/gateScan.ts"],
  allowedMocks: [],
};

function check(
  sources: SourceTexts,
  overrides: Partial<ScanBoundaryConfig> = {},
  present: readonly string[] = [],
) {
  return checkScanBoundary({ ...config, ...overrides }, sources, (path) => present.includes(path));
}

describe("checkScanBoundary", () => {
  it("passes when the adapter alone reads the package and no scanner module is local", () => {
    const result = check({
      "src/scan/index.ts": ADAPTER,
      "src/modes/review.ts": 'import { evaluateGate } from "#app/scan/index";\n',
    });
    expect(result.problems).toEqual([]);
    expect(result.importers).toEqual([]);
  });

  it("fails on a scanner module that comes back under src/", () => {
    const result = check({ "src/scan/index.ts": ADAPTER }, {}, ["src/mcp/terraform/gateScan.ts"]);
    expect(result.problems).toEqual([
      "src/mcp/terraform/gateScan.ts is a scanner module and lives in @arkwarden/scan, not in this repository",
    ]);
  });

  it("fails on a file that imports the package around the adapter, whatever the form", () => {
    for (const line of [
      'import { x } from "@arkwarden/scan";',
      'import type { x } from "@arkwarden/scan/internal/gate";',
      'export { x } from "@arkwarden/scan/internal/sarif";',
      'const m = await import("@arkwarden/scan/internal/host");',
      'const m = require("@arkwarden/scan");',
      "const m = await import(`@arkwarden/scan/internal/process`);",
      'vi.mock("@arkwarden/scan/internal/gate", () => ({}));',
    ]) {
      const result = check({ "src/scan/index.ts": ADAPTER, "src/modes/a.ts": `${line}\n` });
      expect(result.importers, line).toEqual(["src/modes/a.ts"]);
      expect(result.problems[0], line).toContain("src/modes/a.ts reaches @arkwarden/scan");
    }
  });

  it("covers test/ and scripts/ too", () => {
    const result = check({
      "src/scan/index.ts": ADAPTER,
      "test/helper.ts": 'import { x } from "@arkwarden/scan";\n',
      "scripts/tool.ts": 'import { y } from "@arkwarden/scan/internal/gate";\n',
    });
    expect(result.importers).toEqual(["scripts/tool.ts", "test/helper.ts"]);
  });

  it("lets a listed test mock a subpath, in a mock position only", () => {
    const entry = "src/a.test.ts -> @arkwarden/scan/internal/gate";
    const mocked = [
      'vi.mock("@arkwarden/scan/internal/gate", async (importOriginal) => ({',
      '  ...(await importOriginal<typeof import("@arkwarden/scan/internal/gate")>()),',
      "}));",
    ].join("\n");
    expect(
      check({ "src/scan/index.ts": ADAPTER, "src/a.test.ts": mocked }, { allowedMocks: [entry] })
        .problems,
    ).toEqual([]);
    // an import of it is not a mock
    const imported = `${mocked}\nimport { x } from "@arkwarden/scan/internal/gate";\n`;
    expect(
      check({ "src/scan/index.ts": ADAPTER, "src/a.test.ts": imported }, { allowedMocks: [entry] })
        .problems,
    ).toEqual(["src/a.test.ts reaches @arkwarden/scan/internal/gate around src/scan/index.ts"]);
  });

  it("fails on an allowed mock that no longer exists", () => {
    const result = check(
      { "src/scan/index.ts": ADAPTER },
      { allowedMocks: ["src/gone.test.ts -> @arkwarden/scan"] },
    );
    expect(result.problems).toEqual([
      "allowedMocks entry no longer exists: src/gone.test.ts -> @arkwarden/scan",
    ]);
  });

  it("fails on a second definition of a name the adapter re-exports", () => {
    const sources = {
      "src/scan/index.ts": ADAPTER,
      "src/copy.ts": "export function evaluateGate() {}\nexport type Concern = {};\n",
      "src/copy.test.ts": "export function evaluateGate() {}\n",
      "src/own.ts": "export function ownHelper() {}\n",
    };
    expect(check(sources).problems).toEqual([
      "src/copy.ts defines evaluateGate, which @arkwarden/scan exports through src/scan/index.ts",
      "src/copy.ts defines Concern, which @arkwarden/scan exports through src/scan/index.ts",
    ]);
    // a rename in the adapter counts by its exported name
    expect(
      check({ "src/scan/index.ts": ADAPTER, "src/x.ts": "export const sarif = 1;\n" }).problems,
    ).toEqual(["src/x.ts defines sarif, which @arkwarden/scan exports through src/scan/index.ts"]);
  });

  it("lets a listed same-name local stand, and fails on one that is gone", () => {
    const sources = {
      "src/scan/index.ts": ADAPTER,
      "src/a.ts": "export function evaluateGate() {}\n",
    };
    expect(check(sources, { sameNameLocals: ["src/a.ts -> evaluateGate"] }).problems).toEqual([]);
    expect(
      check({ "src/scan/index.ts": ADAPTER }, { sameNameLocals: ["src/a.ts -> evaluateGate"] })
        .problems,
    ).toEqual(["sameNameLocals entry no longer exists: src/a.ts -> evaluateGate"]);
  });

  it("fails on an adapter that defines anything", () => {
    const adapter = `${ADAPTER}export const own = 1;\nimport { z } from "zod";\n`;
    expect(check({ "src/scan/index.ts": adapter }).problems).toEqual([
      "src/scan/index.ts is re-exports only, but has: export const own = 1",
      'src/scan/index.ts is re-exports only, but has: import { z } from "zod"',
    ]);
  });

  it("fails on a missing adapter and on a missing dependency", () => {
    expect(check({}).problems).toEqual(["src/scan/index.ts (the adapter) is missing"]);
    expect(
      checkScanBoundary(config, { "src/scan/index.ts": ADAPTER }, () => false, false).problems,
    ).toEqual(["package.json does not depend on @arkwarden/scan"]);
  });
});

describe("the adapter's own files", () => {
  it("lets the sandbox binding beside the adapter read the package, and the adapter load it", () => {
    const result = check({
      "src/scan/index.ts": `import "#app/scan/sandbox";\n${ADAPTER}`,
      "src/scan/sandbox.ts": 'import { installScanSandbox } from "@arkwarden/scan";\n',
    });
    expect(result.problems).toEqual([]);
  });

  it("still refuses any other import in the adapter", () => {
    const result = check({ "src/scan/index.ts": `import "#app/utils/log";\n${ADAPTER}` });
    expect(result.problems).toEqual([
      'src/scan/index.ts is re-exports only, but has: import "#app/utils/log"',
    ]);
  });
});

describe("packageUses", () => {
  it("reads the package specifier and ignores look-alikes", () => {
    expect(
      packageUses(
        [
          'import a from "@arkwarden/scan";',
          'import b from "@arkwarden/sandbox";',
          'import c from "@arkwarden/scanner-x";',
          'import d from "@arkwarden/scan/internal/gate";',
        ].join("\n"),
      ).map((use) => use.specifier),
    ).toEqual(["@arkwarden/scan", "@arkwarden/scan/internal/gate"]);
  });

  it("tells a mock from an import", () => {
    expect(
      packageUses(
        [
          'vi.mock("@arkwarden/scan", async (o) => ({ ...(await o<typeof import("@arkwarden/scan")>()) }));',
          'import { a } from "@arkwarden/scan/internal/gate";',
        ].join("\n"),
      ),
    ).toEqual([
      { specifier: "@arkwarden/scan", mock: true },
      { specifier: "@arkwarden/scan", mock: false },
      { specifier: "@arkwarden/scan/internal/gate", mock: false },
    ]);
  });
});

describe("adapterExports and exportedDefinitions", () => {
  it("lists exported names, renames and types", () => {
    expect(adapterExports(ADAPTER)).toEqual({
      names: ["evaluateGate", "Concern", "sarif", "RunResult"],
      foreign: [],
    });
  });

  it("finds the definitions a file exports", () => {
    expect(
      exportedDefinitions(
        "export async function a() {}\nexport const b = 1;\nexport interface C {}\nexport type D = 1;\nfunction e() {}\n",
      ),
    ).toEqual(["a", "b", "C", "D"]);
  });
});

describe("this repository", () => {
  it("keeps the scanner in the package", () => {
    const repoRoot = resolve(import.meta.dirname, "..");
    const result = checkScanBoundary(
      readConfig(),
      readSources(sourceFiles()),
      (path) => existsSync(resolve(repoRoot, path)),
      packageJsonDependsOnScan(),
    );
    expect(result.problems).toEqual([]);
  });
});
