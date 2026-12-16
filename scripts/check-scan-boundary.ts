// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The scan boundary: the scanner is the package `@arkwarden/scan`, and nothing of it is
 * defined in this repository.
 *
 * The check fails on:
 *   - a scanner module that comes back under `src/` (`moved` in `scan-boundary.json` lists
 *     the paths that left),
 *   - a file under `src/`, `test/` or `scripts/` other than the adapter (`src/scan/index.ts`)
 *     that imports `@arkwarden/scan` or one of its subpaths, type-only and dynamic imports,
 *     `require`, `vi.mock`, `vi.doMock`, `vi.importActual` and `vi.importMock` included,
 *   - a name the adapter re-exports from the package that another file under `src/` defines
 *     (a second definition of a scanner function, type or constant),
 *   - an adapter that defines anything: it is re-exports only, besides the side-effect import of
 *     its own files under `src/scan/` (the sandbox binding),
 *   - a package.json that does not depend on `@arkwarden/scan`.
 *
 * `sameNameLocals` lists the definitions that share a name with a package export without being
 * a copy of it (`"<file> -> <name>"`); it only shrinks too.
 *
 * `allowedMocks` lists the tests that name a package subpath to mock it, because code
 * inside the package calls that module too and mocking the adapter would leave those calls
 * real. An entry (`"<test> -> <specifier>"`) lets the test name the specifier in `vi.mock`,
 * `vi.doMock`, `vi.importActual`, `vi.importMock` and an `importOriginal<typeof import(...)>`
 * type, and nowhere else. The list can only shrink: the check fails on an entry that no
 * longer exists.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface ScanBoundaryConfig {
  notes?: string[];
  /** Repo-relative paths of the scanner modules that moved into the package. */
  moved: string[];
  /** `"<test> -> <package specifier>"`: tests that mock a package module itself. They only shrink. */
  allowedMocks?: string[];
  /** `"<file> -> <name>"`: a local definition that only shares a name with a package export. They only shrink. */
  sameNameLocals?: string[];
}

/** The adapter: the one module the rest of the Action reads the package through. */
export const SCAN_INDEX = "src/scan/index.ts";
/** The adapter's own files (the sandbox binding beside it) are the only others that name the package. */
const isAdapterFile = (file: string): boolean =>
  file === SCAN_INDEX || (file.startsWith("src/scan/") && !file.endsWith(".test.ts"));
export const SCAN_PACKAGE = "@arkwarden/scan";

/** Repo-relative file -> its source text. */
export type SourceTexts = Record<string, string>;

/** Code-unit order: the same on every machine, unlike `localeCompare`. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** One package specifier a source names. */
export interface PackageUse {
  specifier: string;
  /**
   * Named only to mock it: in `vi.mock`, `vi.doMock`, `vi.importActual` or `vi.importMock`, or in
   * the `typeof import(...)` type argument of `importOriginal`, `vi.importActual` or `vi.importMock`.
   */
  mock: boolean;
}

const PACKAGE_SPECIFIER = String.raw`(@arkwarden\/scan(?:\/[^"'\`]*)?)`;

/**
 * Every use of the scan package a source names, in source order: imports, re-exports,
 * `require`, dynamic imports, and the modules a test mocks or loads through `vi`.
 */
export function packageUses(source: string): PackageUse[] {
  const call = String.raw`\bvi\.(?:mock|doMock|importActual|importMock)\s*(?:<[^>]*>\s*)?\(`;
  const patterns = [
    new RegExp(
      `(?:\\b(?:from|import|require)\\s*\\(?|${call})\\s*["']${PACKAGE_SPECIFIER}["']`,
      "g",
    ),
    new RegExp(`\\btypeof\\s+import\\s*\\(\\s*["']${PACKAGE_SPECIFIER}["']`, "g"),
    new RegExp(`(?:\\b(?:import|require)\\s*\\(|${call})\\s*\`${PACKAGE_SPECIFIER}\``, "g"),
  ];
  const found = new Map<number, PackageUse>();
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1] as string;
      const at = match.index + match[0].length - specifier.length - 1;
      if (found.has(at)) continue;
      const before = source.slice(Math.max(0, at - 80), at);
      const mock =
        match[0].startsWith("vi.") ||
        /\b(?:importOriginal|vi\.import(?:Actual|Mock))\s*<\s*typeof\s+import\s*\(\s*["']$/.test(
          before,
        );
      found.set(at, { specifier, mock });
    }
  }
  return [...found].sort(([a], [b]) => a - b).map(([, use]) => use);
}

/** The statements of an adapter once comments are gone. */
function statementsOf(source: string): string[] {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "");
}

/** A side-effect import of a file of the adapter, which binds what the package needs. */
const ADAPTER_IMPORT = /^import\s+["']#app\/scan\/[\w-]+["']$/;

const REEXPORT =
  /^export\s+(?:type\s+)?(?:\{([\s\S]*)\}|\*(?:\s+as\s+\w+)?)\s+from\s+["']([^"']+)["']$/;

/**
 * The names the adapter re-exports from the package, and the statements that are not a
 * re-export (a definition, a plain import, a local binding).
 */
export function adapterExports(source: string): { names: string[]; foreign: string[] } {
  const names: string[] = [];
  const foreign: string[] = [];
  for (const statement of statementsOf(source)) {
    if (ADAPTER_IMPORT.test(statement)) continue;
    const match = REEXPORT.exec(statement);
    if (!match) {
      foreign.push(statement.split("\n")[0] as string);
      continue;
    }
    if (!(match[2] as string).startsWith(SCAN_PACKAGE)) continue;
    for (const item of (match[1] ?? "").split(",")) {
      const entry = item.trim().replace(/^type\s+/, "");
      if (entry === "") continue;
      names.push(entry.includes(" as ") ? (entry.split(" as ")[1] as string).trim() : entry);
    }
  }
  return { names, foreign };
}

/** The names a source declares and exports. */
export function exportedDefinitions(source: string): string[] {
  const names: string[] = [];
  for (const match of source.matchAll(
    /^export\s+(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|class|enum|interface|type)\s+(\w+)/gm,
  )) {
    names.push(match[1] as string);
  }
  return names;
}

export interface ScanBoundaryResult {
  /** The files that import the package other than the adapter, sorted. */
  importers: string[];
  /** Why the check fails; empty when it passes. */
  problems: string[];
}

/**
 * Checks the repository: `sources` is every `.ts` file under `src/`, `test/` and `scripts/`,
 * `exists` says whether a repo-relative path is there, and `dependsOnScan` is whether
 * package.json lists the package.
 */
export function checkScanBoundary(
  config: ScanBoundaryConfig,
  sources: SourceTexts,
  exists: (path: string) => boolean,
  dependsOnScan = true,
): ScanBoundaryResult {
  const problems = new Set<string>();
  const allowedMocks = config.allowedMocks ?? [];
  const sameNameLocals = config.sameNameLocals ?? [];
  const usedLocals = new Set<string>();

  for (const path of config.moved) {
    if (exists(path)) {
      problems.add(
        `${path} is a scanner module and lives in ${SCAN_PACKAGE}, not in this repository`,
      );
    }
  }

  if (!dependsOnScan) problems.add(`package.json does not depend on ${SCAN_PACKAGE}`);

  const adapter = sources[SCAN_INDEX];
  const adapted = new Set<string>();
  if (adapter === undefined) {
    problems.add(`${SCAN_INDEX} (the adapter) is missing`);
  } else {
    const { names, foreign } = adapterExports(adapter);
    for (const name of names) adapted.add(name);
    for (const statement of foreign) {
      problems.add(`${SCAN_INDEX} is re-exports only, but has: ${statement}`);
    }
  }

  const importers = new Set<string>();
  const usedMocks = new Set<string>();
  for (const [file, source] of Object.entries(sources)) {
    if (isAdapterFile(file) || file.startsWith("scripts/check-scan-boundary")) continue;
    for (const use of packageUses(source)) {
      const entry = `${file} -> ${use.specifier}`;
      if (use.mock && allowedMocks.includes(entry)) {
        usedMocks.add(entry);
        continue;
      }
      importers.add(file);
      problems.add(
        `${file} reaches ${use.specifier} around ${SCAN_INDEX}${
          use.mock ? " (mock it by listing it in allowedMocks)" : ""
        }`,
      );
    }
    if (file.startsWith("src/") && !file.endsWith(".test.ts")) {
      for (const name of exportedDefinitions(source)) {
        const entry = `${file} -> ${name}`;
        if (adapted.has(name) && sameNameLocals.includes(entry)) usedLocals.add(entry);
        else if (adapted.has(name)) {
          problems.add(
            `${file} defines ${name}, which ${SCAN_PACKAGE} exports through ${SCAN_INDEX}`,
          );
        }
      }
    }
  }
  for (const entry of allowedMocks) {
    if (!usedMocks.has(entry)) problems.add(`allowedMocks entry no longer exists: ${entry}`);
  }
  for (const entry of sameNameLocals) {
    if (!usedLocals.has(entry)) problems.add(`sameNameLocals entry no longer exists: ${entry}`);
  }

  return { importers: [...importers].sort(compareText), problems: [...problems] };
}

export function readConfig(): ScanBoundaryConfig {
  return JSON.parse(
    readFileSync(resolve(repoRoot, "scripts/scan-boundary.json"), "utf8"),
  ) as ScanBoundaryConfig;
}

/** Every `.ts` file under `src/`, `test/` and `scripts/`, repo-relative with `/` separators, sorted. */
export function sourceFiles(): string[] {
  return ["src", "test", "scripts"]
    .flatMap((dir) =>
      readdirSync(resolve(repoRoot, dir), { recursive: true, encoding: "utf8" }).map(
        (file) => `${dir}/${file.replaceAll("\\", "/")}`,
      ),
    )
    .filter((file) => file.endsWith(".ts") && !file.includes("node_modules/"))
    .sort(compareText);
}

/** The source text of each file. */
export function readSources(files: readonly string[]): SourceTexts {
  const sources: SourceTexts = {};
  for (const file of files) sources[file] = readFileSync(resolve(repoRoot, file), "utf8");
  return sources;
}

/** Does package.json name the package as a dependency of any kind? */
export function packageJsonDependsOnScan(): boolean {
  const pkg = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8")) as Record<
    string,
    Record<string, string> | undefined
  >;
  return [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies].some(
    (deps) => deps !== undefined && SCAN_PACKAGE in deps,
  );
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const config = readConfig();
  const result = checkScanBoundary(
    config,
    readSources(sourceFiles()),
    (path) => existsSync(resolve(repoRoot, path)),
    packageJsonDependsOnScan(),
  );
  if (result.problems.length > 0) {
    console.error("scan boundary check failed (scripts/scan-boundary.json):");
    for (const problem of result.problems) console.error(`- ${problem}`);
    process.exit(1);
  }
  console.log(
    `scan boundary check passed: ${config.moved.length} scanner modules stay out of src/, ${SCAN_PACKAGE} is read through ${SCAN_INDEX} (${config.allowedMocks?.length ?? 0} allowed mocks)`,
  );
}
