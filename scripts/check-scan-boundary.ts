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
 * The graph is esbuild's metafile, as in `check-entrypoint-imports.ts`. esbuild
 * drops type-only imports, so only runtime edges count. Only files under `src/`
 * are nodes: `package.json` (reached through `#package.json`) is shared.
 *
 * `--list` prints the scan file set, one path per line, in code-unit order.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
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
}

/** File -> the `src/` files it imports at runtime. */
export type ImportGraph = Record<string, readonly string[]>;

export interface ScanBoundaryResult {
  /** The scan files, sorted. */
  scan: string[];
  /** Every edge from a scan file into an agent file, sorted. */
  edges: string[];
  /** Why the check fails; empty when it passes. */
  problems: string[];
}

/** Code-unit order: the same on every machine, unlike `localeCompare`. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function matchesRule(file: string, rules: readonly string[]): boolean {
  return rules.some((rule) => (rule.endsWith("/") ? file.startsWith(rule) : file === rule));
}

export function checkScanBoundary(
  graph: ImportGraph,
  config: ScanBoundaryConfig,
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

  return { scan: [...scan].sort(compareText), edges: sortedEdges, problems };
}

export function readConfig(path = configPath): ScanBoundaryConfig {
  return JSON.parse(readFileSync(path, "utf8")) as ScanBoundaryConfig;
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
  const result = checkScanBoundary(await loadImportGraph(config.seeds), config);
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
      `scan boundary check passed: ${result.scan.length} scan files, ${result.edges.length} allowed edges into agent code`,
    );
  }
}
