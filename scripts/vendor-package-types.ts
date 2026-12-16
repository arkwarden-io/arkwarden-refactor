/**
 * Vendors the `@arkwarden/*` type declarations into `dist/vendor/` and
 * rewrites the emitted `.d.ts` files to reference them relatively.
 *
 * WHY. The runtime bundle is self-contained (esbuild inlines the packages), but
 * `tsc -p tsconfig.exports.json` emits declarations that reference
 * `@arkwarden/core/time` etc. Those packages live on a RESTRICTED GitHub
 * Packages scope, so an external consumer of this package's TYPES cannot
 * resolve them — `skipLibCheck` hides it until someone actually uses the type.
 * Copying the declarations in and rewriting the specifiers makes the published
 * types as self-contained as the runtime already is.
 *
 * Runs after declaration emit in `pnpm build`. Fails the build if any bare
 * `@arkwarden/` specifier survives in `dist/**\/*.d.ts`, so a new package
 * reference can't ship unresolvable.
 */
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const distDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const vendorDir = join(distDir, "vendor", "@arkwarden");
const nodeModulesScope = resolve(distDir, "..", "node_modules", "@arkwarden");

/**
 * The character class MUST include the hyphen. It did not until `policy-spec`
 * and `report-contract` were adopted: every package before them was a single
 * word, so `[a-z]+` matched everything and the gap was invisible. With the
 * hyphen missing this regex drives BOTH halves of the script wrong in the same
 * direction — the two packages are never discovered, so their types are never
 * vendored, and the guard below cannot see the bare specifiers it exists to
 * catch. The build passed while `dist/**\/*.d.ts` shipped
 * `@arkwarden/policy-spec` references no external consumer can resolve.
 */
const SPECIFIER = /"@arkwarden\/([a-z-]+)(\/[\w./-]+)?"/g;

/**
 * `#app/*` subpath imports survive declaration emit, and NodeNext resolves them
 * through the published `imports` map into raw `src/*.ts` — dragging unchecked
 * SOURCES into a consumer's program (checked with the consumer's flags, so
 * `allowImportingTsExtensions` errors and lib-type clashes surface as theirs).
 * The declaration tree in dist/ mirrors src/, so every `#app/<p>` has a
 * relative `dist/<p>.d.ts` sibling to point at instead.
 */
const APP_SPECIFIER = /"#app\/([\w./-]+)"/g;
// "#app/modes" is special-cased in the imports map to the modes barrel.
const APP_DIR_BARRELS: Record<string, string> = { modes: "modes/index" };

/**
 * A vendored package's own `#src/*` subpath imports (the scanner's declarations use them) lose
 * their package.json `imports` map when copied, so each points at the vendored sibling instead.
 */
const PACKAGE_SPECIFIER_OWN = /"#src\/([\w./-]+)"/g;

function walkDts(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory() && entry.name.endsWith(".d.ts"))
    .map((entry) => join(entry.parentPath, entry.name));
}

function vendorPackage(pkg: string, vendored: Set<string>): void {
  if (vendored.has(pkg)) return;
  vendored.add(pkg);
  const src = join(nodeModulesScope, pkg, "dist");
  if (!existsSync(src)) {
    throw new Error(
      `cannot vendor types for @arkwarden/${pkg}: ${src} does not exist — build the packages workspace first`,
    );
  }
  cpSync(src, join(vendorDir, pkg), {
    recursive: true,
    filter: (p) => !p.endsWith(".map") && !p.endsWith(".js"),
  });
}

function relativeTo(file: string, target: string): string {
  let rel = relative(dirname(file), target).split(sep).join(posix.sep);
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return rel;
}

function rewriteFile(file: string, vendored: Set<string>): boolean {
  const original = readFileSync(file, "utf8");
  let rewritten = original.replace(SPECIFIER, (_m, pkg: string, subpath: string | undefined) => {
    vendorPackage(pkg, vendored);
    // point at the vendored declaration's .js name — Node16/bundler resolution
    // maps it to the sibling .d.ts exactly as it does for our own emit.
    const target = join(vendorDir, pkg, `${subpath ? subpath.slice(1) : "index"}.js`);
    return `"${relativeTo(file, target)}"`;
  });
  rewritten = rewritten.replace(APP_SPECIFIER, (_m, sub: string) => {
    const target = join(distDir, `${APP_DIR_BARRELS[sub] ?? sub}.js`);
    return `"${relativeTo(file, target)}"`;
  });
  const vendoredIn = relative(vendorDir, file).split(sep)[0];
  if (!relative(vendorDir, file).startsWith("..") && vendoredIn !== undefined) {
    rewritten = rewritten.replace(PACKAGE_SPECIFIER_OWN, (_m, sub: string) => {
      const target = join(vendorDir, vendoredIn, `${sub}.js`);
      return `"${relativeTo(file, target)}"`;
    });
  }
  if (rewritten !== original) writeFileSync(file, rewritten);
  return rewritten !== original;
}

const vendored = new Set<string>();
let rewrites = 0;

// Pass 1: our own emitted declarations.
for (const file of walkDts(distDir)) {
  if (file.startsWith(join(distDir, "vendor"))) continue;
  if (rewriteFile(file, vendored)) rewrites++;
}

// Pass 2: vendored declarations may reference OTHER @arkwarden packages
// (e.g. sandbox types referencing core). Iterate until the set is closed.
let previousCount = -1;
while (previousCount !== vendored.size) {
  previousCount = vendored.size;
  if (!existsSync(vendorDir)) break;
  for (const file of walkDts(vendorDir)) {
    if (rewriteFile(file, vendored)) rewrites++;
  }
}

// Guard: no MODULE SPECIFIER under dist/ may still name the restricted scope.
// Doc-comment prose mentioning the packages is fine — only a quoted specifier
// makes a consumer's compiler try to resolve the scope.
const survivors: string[] = [];
for (const file of walkDts(distDir)) {
  const content = readFileSync(file, "utf8");
  SPECIFIER.lastIndex = 0;
  APP_SPECIFIER.lastIndex = 0;
  PACKAGE_SPECIFIER_OWN.lastIndex = 0;
  if (
    SPECIFIER.test(content) ||
    APP_SPECIFIER.test(content) ||
    PACKAGE_SPECIFIER_OWN.test(content)
  ) {
    survivors.push(file);
  }
}
if (survivors.length > 0) {
  console.error("bare @arkwarden or package-internal # specifiers survive in:");
  for (const s of survivors) console.error(`  ${relative(distDir, s)}`);
  process.exit(1);
}

console.log(
  `vendored types for ${vendored.size} package(s) [${[...vendored].sort().join(", ")}], rewrote ${rewrites} file(s)`,
);
