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
 * The scan's public API is `src/scan/index.ts` (a seed). The files listed in
 * `consumers` must reach scan code only through it, type-only imports included,
 * except for the domain-free helpers listed in `shared`. The check fails on:
 *   - a consumer import of a scan file that is neither the index nor shared,
 *   - a consumer that does not exist, or a shared file that is not scan code.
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
  /** Files outside the scan code that must import it only through {@link SCAN_INDEX}. */
  consumers?: string[];
  /** Scan files a consumer may still import directly: domain-free helpers both halves use. */
  shared?: string[];
}

/** The scan's public API module. */
export const SCAN_INDEX = "src/scan/index.ts";

/**
 * Repo-relative file -> its source text: the scan files, their tests and the
 * files in `consumers`. A scan file whose text is absent is checked by its
 * runtime imports alone.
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
  /** Why the check fails; empty when it passes. */
  problems: string[];
}

/** Code-unit order: the same on every machine, unlike `localeCompare`. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Every file a source imports or re-exports, type-only imports included, and
 * every module a test mocks or loads through `vi.mock`, `vi.doMock` or
 * `vi.importActual`: `#app/*` specifiers through the `imports` map in
 * package.json, and relative ones (a `.ts` or `.json` extension is kept).
 */
export function importedFiles(file: string, source: string): string[] {
  const found = new Set<string>();
  const specifiers =
    /(?:\b(?:from|import)\s*\(?|\bvi\.(?:mock|doMock|importActual)\s*(?:<[^>]*>\s*)?\()\s*["']([#.][^"']*)["']/g;
  for (const match of source.matchAll(specifiers)) {
    const specifier = match[1]!;
    if (specifier === "#app/modes") found.add("src/modes/index.ts");
    else if (specifier.startsWith("#app/")) found.add(`src/${specifier.slice(5)}.ts`);
    else if (specifier.startsWith(".")) {
      const path = posix.join(posix.dirname(file), specifier);
      found.add(/\.(?:ts|json)$/.test(path) ? path : `${path}.ts`);
    }
  }
  return [...found].sort(compareText);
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
  for (const consumer of [...(config.consumers ?? [])].sort(compareText)) {
    const source = sources[consumer];
    if (source === undefined) {
      problems.push(`consumer ${consumer} does not exist`);
      continue;
    }
    if (scan.has(consumer)) problems.push(`consumer ${consumer} is scan code`);
    for (const imported of importedFiles(consumer, source)) {
      if (imported !== SCAN_INDEX && scan.has(imported) && !shared.has(imported)) {
        problems.push(`${consumer} imports scan code around ${SCAN_INDEX}: ${imported}`);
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
    problems,
  };
}

export function readConfig(path = configPath): ScanBoundaryConfig {
  return JSON.parse(readFileSync(path, "utf8")) as ScanBoundaryConfig;
}

/** Every `.ts` file under `src/`, repo-relative with `/` separators, sorted. */
export function sourceFiles(): string[] {
  return readdirSync(resolve(repoRoot, "src"), { recursive: true, encoding: "utf8" })
    .map((file) => `src/${file.replaceAll("\\", "/")}`)
    .filter((file) => file.endsWith(".ts"))
    .sort(compareText);
}

/** The source text of each file; a file that cannot be read is left out. */
export function readSources(files: readonly string[]): SourceTexts {
  const sources: SourceTexts = {};
  for (const file of files) {
    try {
      sources[file] = readFileSync(resolve(repoRoot, file), "utf8");
    } catch {
      // Reported by the check as a consumer that does not exist.
    }
  }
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
    readSources([...sourceFiles(), ...(config.consumers ?? [])]),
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
      `scan boundary check passed: ${result.scan.length} scan files, ${result.edges.length} allowed edges into agent code, ${result.testEdges.length} allowed test edges`,
    );
  }
}
