// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The scan boundary: which runtime imports the Terraform scanner code still
 * makes into agent code.
 *
 * The scanner code (the seeds in `scan-boundary.json` and everything they import
 * at runtime) is meant to stand on its own, without the agent half of the
 * Action. This check walks that import graph from the seeds and stops at agent
 * files: a file reached only THROUGH an agent file is not scan code. Every file
 * the walk reaches that is not an agent file is scan code. Each import from a
 * scan file into an agent file is an edge, and every edge must be listed in
 * `allowedEdges`.
 *
 * The lists can only shrink. The check fails on:
 *   - an edge from a scan file into an agent file that is not allowed (a new one),
 *   - an allowed edge that no longer exists (remove it from the list),
 *   - an agent file no scan file imports any more (remove it from the list),
 *   - an agent file the walk reaches that is not listed, or a listed one that
 *     matches none of the `agentRules` (the classification must stay explainable),
 *   - a seed that is not in the graph (renamed or deleted).
 *
 * esbuild drops type-only imports, so every scan file's source is also read as
 * text (`importedFiles`): an import from it, type-only included, of a `src/`
 * file that is not scan code is an edge too, and must be listed like one.
 *
 * The scan code's tests move with it: a test beside a scan file
 * (`<stem>.test.ts` or `<stem>.<anything>.test.ts`) may import only scan code,
 * its fixtures (`__fixtures__/`) and helpers outside `src/`. Its imports are read
 * as text too, type-only ones, `vi.mock` and `vi.importActual` included. Every
 * import of other `src/` code must be listed in `allowedTestEdges`, which can only
 * shrink: the check fails on an import not listed and on a listed one that no
 * longer exists.
 *
 * The scan's public API is `src/scan/index.ts` (a seed). Every other `src/` file,
 * tests included, and every `.ts` file under `test/` (the harnesses, evals and their
 * helpers, read like tests) is agent code and reaches scan code only through it,
 * type-only and dynamic imports, `vi.mock`, `vi.doMock` and `vi.importActual` included.
 * A test of scan code is not agent code: one beside a scan file, as above, or one
 * that imports no `src/` code outside the scan code (its fixtures aside), itself or
 * through its helpers under `test/`, which under `test/` holds for a helper as well as
 * a `.test.ts` file. A helper under `test/` that agent code imports is agent code. Agent
 * code may still import two kinds of scan file directly: the domain-free helpers
 * listed in `shared`, which both halves keep a copy of, and the generic sandbox
 * listed in `sandbox`, which is to move to a package of its own. An agent test
 * that has to mock a scan module itself, because scan code it runs calls the
 * module too, is listed in `allowedAgentMocks` as `"<test> -> <scan file>"`: the
 * entry lets the test name the file in `vi.mock`, `vi.doMock`, `vi.importActual`
 * and an `importOriginal<typeof import(...)>` type, and nowhere else. The check
 * fails on:
 *   - an agent file's import of a scan file that is not the index, shared or
 *     sandbox, and is not an allowed mock,
 *   - an allowed mock that no longer exists (the list only shrinks),
 *   - a shared or sandbox file that is not scan code,
 *   - a shared or sandbox file no agent file imports (type-only imports and mocks count).
 *
 * The graph is esbuild's metafile, as in `check-entrypoint-imports.ts`: the scan
 * code is what the seeds reach at runtime. Only files under `src/` are nodes:
 * `package.json` (reached through `#package.json`) is shared.
 *
 * `--list` prints the scan file set, one path per line, in code-unit order.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const configPath = resolve(repoRoot, "scripts/scan-boundary.json");

export interface ScanBoundaryConfig {
  notes?: string[];
  /** Entry files of the scanner code, repo-relative. */
  seeds: string[];
  /** Why a file is agent code: an entry ending in `/` is a directory prefix, any other an exact path. */
  agentRules: string[];
  /** The agent files the scan closure imports, repo-relative. */
  agent: string[];
  /** `"<scan file> -> <agent file>"`. */
  allowedEdges: string[];
  /** `"<test of a scan file> -> <file outside the scan code>"`: the exceptions, which only shrink. */
  allowedTestEdges?: string[];
  /** Scan files agent code may still import directly: domain-free helpers both halves use. */
  shared?: string[];
  /** Scan files agent code may still import directly: the generic sandbox, bound for a package. */
  sandbox?: string[];
  /**
   * `"<agent test> -> <scan file>"`: an agent test that mocks a scan module itself rather than
   * {@link SCAN_INDEX}. The exceptions, which only shrink.
   */
  allowedAgentMocks?: string[];
}

/** The scan's public API module. */
export const SCAN_INDEX = "src/scan/index.ts";

/**
 * Repo-relative file -> its source text: every `.ts` file under `src/` and `test/`.
 * A scan file whose text is absent is checked by its runtime imports alone.
 */
export type SourceTexts = Record<string, string | undefined>;

/** File -> the `src/` files it imports at runtime. */
export type ImportGraph = Record<string, readonly string[]>;

export interface ScanBoundaryResult {
  /** The scan files, sorted. */
  scan: string[];
  /** Every edge from a scan file into an agent file, type-only ones included, sorted. */
  edges: string[];
  /** Every import of a scan file's test into code outside the scan code, sorted. */
  testEdges: string[];
  /** The agent files whose imports were checked against the index, sorted. */
  agentFiles: string[];
  /** Why the check fails; empty when it passes. */
  problems: string[];
}

/** Code-unit order: the same on every machine, unlike `localeCompare`. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** One file a source names in an import, a re-export, a dynamic import or a mock. */
export interface ImportUse {
  file: string;
  /**
   * Named only to mock it: in `vi.mock`, `vi.doMock`, `vi.importActual` or `vi.importMock`,
   * or in the `typeof import(...)` type argument of `importOriginal`, `vi.importActual` or
   * `vi.importMock`.
   */
  mock: boolean;
}

/**
 * Every file a source names, in source order: what it imports, re-exports or
 * `require`s, type-only imports included, and every module a test mocks or loads
 * through `vi.mock`, `vi.doMock`, `vi.importActual` or `vi.importMock`, in quotes or
 * a template literal without a placeholder. `#app/*` specifiers resolve through
 * the `imports` map in package.json, relative ones beside the source (a `.ts` or
 * `.json` extension is kept, a `.js` one read as `.ts`); package specifiers are left out.
 */
export function importUses(file: string, source: string): ImportUse[] {
  // A module named in a mock's type argument (`vi.importActual<typeof import("a")>("b")`) sits
  // inside the text the first pattern consumes, so type arguments are read on their own too.
  const patterns = [
    /(?:\b(?:from|import|require)\s*\(?|\bvi\.(?:mock|doMock|importActual|importMock)\s*(?:<[^>]*>\s*)?\()\s*["']([#.][^"']*)["']/g,
    /\btypeof\s+import\s*\(\s*["']([#.][^"']*)["']/g,
    // A call may name its module in a template literal; one without a placeholder is a plain path.
    /(?:\b(?:import|require)\s*\(|\bvi\.(?:mock|doMock|importActual|importMock)\s*(?:<[^>]*>\s*)?\()\s*`([#.][^`$]*)`/g,
  ];
  const found = new Map<number, ImportUse>();
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1]!;
      const at = match.index + match[0].length - specifier.length - 1;
      if (found.has(at)) continue;
      let path: string;
      if (specifier === "#app/modes") path = "src/modes/index.ts";
      else if (specifier.startsWith("#app/")) path = `src/${specifier.slice(5)}.ts`;
      else if (specifier.startsWith(".")) {
        const joined = posix.join(posix.dirname(file), specifier);
        // Vitest and TypeScript both resolve `./a.js` to `./a.ts`.
        path = /\.(?:ts|json)$/.test(joined) ? joined : `${joined.replace(/\.js$/, "")}.ts`;
      } else continue;
      const before = source.slice(Math.max(0, at - 80), at);
      const mock =
        match[0].startsWith("vi.") ||
        /\b(?:importOriginal|vi\.import(?:Actual|Mock))\s*<\s*typeof\s+import\s*\(\s*["']$/.test(
          before,
        );
      found.set(at, { file: path, mock });
    }
  }
  return [...found].sort(([a], [b]) => a - b).map(([, use]) => use);
}

/** Every file {@link importUses} finds, once each, sorted. */
export function importedFiles(file: string, source: string): string[] {
  return [...new Set(importUses(file, source).map((use) => use.file))].sort(compareText);
}

/**
 * Is `test` a test of scan code: beside a scan file, or importing no `src/` code
 * but scan code and fixtures (and at least some scan code), itself or through the
 * helpers under `test/` it imports? Every file under `test/` is test code, so there
 * a helper can be one too.
 */
export function isScanTest(
  test: string,
  source: string,
  scan: ReadonlySet<string>,
  sources: SourceTexts = {},
): boolean {
  if (scanFileOfTest(test, scan) !== undefined) return true;
  if (!test.endsWith(".test.ts") && !test.startsWith("test/")) return false;
  const reached = reachedSource(test, source, sources).filter(
    (file) => !file.includes("/__fixtures__/"),
  );
  return reached.length > 0 && reached.every((file) => scan.has(file));
}

/** The `src/` files a file imports, itself or through the helpers under `test/` it imports. */
function reachedSource(
  file: string,
  source: string,
  sources: SourceTexts,
  seen = new Set([file]),
): string[] {
  const reached: string[] = [];
  for (const imported of importedFiles(file, source)) {
    const helper = imported.startsWith("test/") ? sources[imported] : undefined;
    if (imported.startsWith("src/")) reached.push(imported);
    else if (helper !== undefined && !seen.has(imported)) {
      seen.add(imported);
      reached.push(...reachedSource(imported, helper, sources, seen));
    }
  }
  return reached;
}

/** The scan file a test sits beside (`<stem>.test.ts`, `<stem>.<anything>.test.ts`), if any. */
export function scanFileOfTest(test: string, scan: ReadonlySet<string>): string | undefined {
  if (!test.endsWith(".test.ts")) return undefined;
  let stem = test.slice(0, -".test.ts".length);
  for (;;) {
    if (scan.has(`${stem}.ts`)) return `${stem}.ts`;
    const dot = stem.lastIndexOf(".");
    if (dot <= stem.lastIndexOf("/")) return undefined;
    stem = stem.slice(0, dot);
  }
}

function matchesRule(file: string, rules: readonly string[]): boolean {
  return rules.some((rule) => (rule.endsWith("/") ? file.startsWith(rule) : file === rule));
}

export function checkScanBoundary(
  graph: ImportGraph,
  config: ScanBoundaryConfig,
  sources: SourceTexts = {},
): ScanBoundaryResult {
  const listedAgent = new Set(config.agent);
  const isAgent = (file: string) => listedAgent.has(file) || matchesRule(file, config.agentRules);
  const problems: string[] = [];

  for (const seed of config.seeds) {
    if (!(seed in graph)) problems.push(`seed ${seed} is not in the import graph`);
    if (isAgent(seed)) problems.push(`seed ${seed} is an agent file`);
  }

  const scan = new Set<string>();
  const edges = new Set<string>();
  const reachedAgent = new Set<string>();
  const queue = config.seeds.filter((seed) => seed in graph && !isAgent(seed));
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (scan.has(file)) continue;
    scan.add(file);
    for (const imported of graph[file] ?? []) {
      if (isAgent(imported)) {
        reachedAgent.add(imported);
        edges.add(`${file} -> ${imported}`);
      } else if (!scan.has(imported)) {
        queue.push(imported);
      }
    }
  }

  // esbuild drops type-only imports: read every scan file's own imports too.
  const outsideScan = (file: string) => file.startsWith("src/") && !scan.has(file);
  for (const file of scan) {
    const source = file.endsWith(".ts") ? sources[file] : undefined;
    if (source === undefined) continue;
    for (const imported of importedFiles(file, source)) {
      if (outsideScan(imported)) {
        reachedAgent.add(imported);
        edges.add(`${file} -> ${imported}`);
      }
    }
  }

  const allowed = new Set(config.allowedEdges);
  const sortedEdges = [...edges].sort(compareText);
  for (const edge of sortedEdges) {
    if (!allowed.has(edge)) problems.push(`new edge from scan code into agent code: ${edge}`);
  }
  for (const edge of [...allowed].sort(compareText)) {
    if (!edges.has(edge)) problems.push(`allowed edge no longer exists, remove it: ${edge}`);
  }
  for (const file of [...reachedAgent].sort(compareText)) {
    if (!listedAgent.has(file))
      problems.push(`agent file reached but not listed in "agent": ${file}`);
  }
  for (const file of [...listedAgent].sort(compareText)) {
    if (!reachedAgent.has(file)) {
      problems.push(`agent file no longer imported by scan code, remove it: ${file}`);
    }
    if (!matchesRule(file, config.agentRules)) {
      problems.push(`agent file matches no entry of "agentRules": ${file}`);
    }
  }

  const shared = new Set(config.shared ?? []);
  for (const file of [...shared].sort(compareText)) {
    if (!scan.has(file)) problems.push(`shared file is not scan code, remove it: ${file}`);
  }
  const sandbox = new Set(config.sandbox ?? []);
  for (const file of [...sandbox].sort(compareText)) {
    if (!scan.has(file)) problems.push(`sandbox file is not scan code, remove it: ${file}`);
  }

  // Agent code reaches scan code only through the index.
  const direct = (file: string) => file === SCAN_INDEX || shared.has(file) || sandbox.has(file);
  const allowedMocks = new Set(config.allowedAgentMocks ?? []);
  const usedMocks = new Set<string>();
  const agent = new Set<string>();
  for (const file of Object.keys(sources)) {
    const source = sources[file];
    if (source === undefined || !/^(?:src|test)\//.test(file) || !file.endsWith(".ts")) continue;
    if (!scan.has(file) && !isScanTest(file, source, scan, sources)) agent.add(file);
  }
  // A helper under test/ that agent code imports is agent code too, or it would carry the
  // agent code's imports of scan code around the index.
  const pending = [...agent];
  while (pending.length > 0) {
    const file = pending.pop()!;
    for (const imported of importedFiles(file, sources[file]!)) {
      if (imported.startsWith("test/") && sources[imported] !== undefined && !agent.has(imported)) {
        agent.add(imported);
        pending.push(imported);
      }
    }
  }
  const agentFiles = [...agent].sort(compareText);
  const usedDirect = new Set<string>();
  for (const file of agentFiles) {
    const source = sources[file]!;
    const around = new Set<string>();
    for (const use of importUses(file, source)) {
      if (shared.has(use.file) || sandbox.has(use.file)) usedDirect.add(use.file);
      if (!scan.has(use.file) || direct(use.file)) continue;
      const edge = `${file} -> ${use.file}`;
      if (use.mock && allowedMocks.has(edge)) usedMocks.add(edge);
      else around.add(use.file);
    }
    for (const imported of [...around].sort(compareText)) {
      problems.push(`${file} imports scan code around ${SCAN_INDEX}: ${imported}`);
    }
  }
  for (const edge of [...allowedMocks].sort(compareText)) {
    if (!usedMocks.has(edge))
      problems.push(`allowed agent mock no longer exists, remove it: ${edge}`);
  }
  // An exemption lets agent code import a scan file around the index; one no agent file uses
  // would let the next one do so unchecked.
  for (const [list, files] of [
    ["shared", shared],
    ["sandbox", sandbox],
  ] as const) {
    for (const file of [...files].sort(compareText)) {
      if (scan.has(file) && !usedDirect.has(file)) {
        problems.push(`${list} file no agent file imports, remove it: ${file}`);
      }
    }
  }

  const testEdges = new Set<string>();
  for (const test of Object.keys(sources)) {
    const source = sources[test];
    if (source === undefined || scanFileOfTest(test, scan) === undefined) continue;
    for (const imported of importedFiles(test, source)) {
      if (outsideScan(imported) && !imported.includes("/__fixtures__/")) {
        testEdges.add(`${test} -> ${imported}`);
      }
    }
  }
  const allowedTest = new Set(config.allowedTestEdges ?? []);
  const sortedTestEdges = [...testEdges].sort(compareText);
  for (const edge of sortedTestEdges) {
    if (!allowedTest.has(edge)) problems.push(`a test of scan code imports agent code: ${edge}`);
  }
  for (const edge of [...allowedTest].sort(compareText)) {
    if (!testEdges.has(edge))
      problems.push(`allowed test edge no longer exists, remove it: ${edge}`);
  }

  return {
    scan: [...scan].sort(compareText),
    edges: sortedEdges,
    testEdges: sortedTestEdges,
    agentFiles,
    problems,
  };
}

export function readConfig(path = configPath): ScanBoundaryConfig {
  return JSON.parse(readFileSync(path, "utf8")) as ScanBoundaryConfig;
}

/** Every `.ts` file under `src/` and `test/`, repo-relative with `/` separators, sorted. */
export function sourceFiles(): string[] {
  return ["src", "test"]
    .flatMap((dir) =>
      readdirSync(resolve(repoRoot, dir), { recursive: true, encoding: "utf8" }).map(
        (file) => `${dir}/${file.replaceAll("\\", "/")}`,
      ),
    )
    .filter((file) => file.endsWith(".ts"))
    .sort(compareText);
}

/** The source text of each file. */
export function readSources(files: readonly string[]): SourceTexts {
  const sources: SourceTexts = {};
  for (const file of files) sources[file] = readFileSync(resolve(repoRoot, file), "utf8");
  return sources;
}

/** The runtime import graph of the seeds, from esbuild's metafile. */
export async function loadImportGraph(seeds: readonly string[]): Promise<ImportGraph> {
  const result = await build({
    entryPoints: seeds.map((seed) => resolve(repoRoot, seed)),
    absWorkingDir: repoRoot,
    // Nothing is written; splitting needs an outdir to resolve `#app/*` across entries.
    outdir: resolve(repoRoot, ".tmp/scan-boundary"),
    bundle: true,
    write: false,
    metafile: true,
    platform: "node",
    format: "esm",
    packages: "external",
    splitting: true,
    logLevel: "silent",
  });
  const graph: Record<string, string[]> = {};
  for (const [file, input] of Object.entries(result.metafile.inputs)) {
    if (!file.startsWith("src/")) continue;
    graph[file] = input.imports
      .filter((imported) => !imported.external && imported.path.startsWith("src/"))
      .map((imported) => imported.path);
  }
  return graph;
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const config = readConfig();
  const result = checkScanBoundary(
    await loadImportGraph(config.seeds),
    config,
    readSources(sourceFiles()),
  );
  if (process.argv.includes("--list")) {
    process.stdout.write(`${result.scan.join("\n")}\n`);
  }
  if (result.problems.length > 0) {
    console.error("scan boundary check failed (scripts/scan-boundary.json):");
    for (const problem of result.problems) console.error(`- ${problem}`);
    process.exit(1);
  }
  if (!process.argv.includes("--list")) {
    console.log(
      `scan boundary check passed: ${result.scan.length} scan files, ${result.edges.length} allowed edges into agent code, ${result.testEdges.length} allowed test edges, ${result.agentFiles.length} agent files through ${SCAN_INDEX} (${config.allowedAgentMocks?.length ?? 0} allowed mocks)`,
    );
  }
}
