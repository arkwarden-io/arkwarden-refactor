/**
 * Guard for the published bundle: `src/mcp/arkConfig.ts` must run before arktype starts up.
 *
 * arktype reads its configuration when it builds its scopes, at module evaluation. A
 * `configure()` call that runs after that is merged into the global config but never reaches
 * the scopes already built, so the setting silently does nothing. The source keeps the order by
 * importing `#app/mcp/arkConfig` first in every entry point that reaches arktype; with code
 * splitting, though, arktype lands in a shared chunk that an entry can evaluate through any of
 * its imports, so nothing but the built output says which runs first. `esbuild.config.js` runs
 * this check against the built files, so a regression fails the build instead of shipping.
 *
 * The check follows ES module evaluation order over the output files: an entry's static
 * imports in order, depth first, each file's own body after its imports. Within a file,
 * modules run in the order esbuild wrote them, which it marks with a `// <path>` comment per
 * module when the output is not minified.
 */

/** esbuild's comment before the code of the module that calls `configure()`. */
const ARK_CONFIG_MODULE = "// src/mcp/arkConfig.ts";
/** esbuild's comment before the code of any arktype module (`out/config.js` defines `configure`). */
const ARKTYPE_MODULE = /^\/\/ (?:\S*\/)?node_modules\/arktype\/out\/(\S+)$/;

/** The relative static imports of one output file, in order (`import ... from "./x.js"`). */
function staticImports(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/^import\s(?:[^;"']*?\sfrom\s)?["'](\.\/[^"']+)["'];/gm)) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

function resolve(from: string, spec: string): string {
  const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/") + 1) : "";
  return `${dir}${spec.slice(2)}`;
}

/** What an entry evaluates first: the arktype module or the `configure()` call. */
export interface ArkConfigOrder {
  entry: string;
  /** the first arktype module the entry evaluates other than `out/config.js`, or null */
  firstArktype: string | null;
  /** whether the entry evaluates `configure()` before `firstArktype` */
  configuredFirst: boolean;
  /** whether the entry evaluates `configure()` at all */
  configured: boolean;
}

/**
 * The evaluation order of arktype and `configure()` for each entry. `read` returns an output
 * file's text by the path the entries and imports name (relative paths resolve against the
 * importing file's directory).
 */
export function arkConfigOrder(
  entries: string[],
  read: (file: string) => string,
): ArkConfigOrder[] {
  return entries.map((entry) => {
    const seen = new Set<string>();
    let firstArktype: string | null = null;
    let configured = false;
    let configuredFirst = false;
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = read(file);
      for (const spec of staticImports(text)) visit(resolve(file, spec));
      const lines = text.split("\n");
      lines.forEach((line, i) => {
        if (line === ARK_CONFIG_MODULE) {
          // a module esbuild wrapped for lazy evaluation is indented inside its wrapper, and its
          // position says nothing about when it runs
          if (/^\s/.test(lines[i + 1] ?? "")) {
            throw new Error(`${file}: ${ARK_CONFIG_MODULE} is wrapped; its order cannot be read`);
          }
          if (!configured) configuredFirst = firstArktype === null;
          configured = true;
          return;
        }
        const arktype = ARKTYPE_MODULE.exec(line)?.[1];
        if (arktype && arktype !== "config.js" && firstArktype === null) {
          firstArktype = arktype;
        }
      });
    };
    visit(entry);
    return { entry, firstArktype, configured, configuredFirst };
  });
}

/** Throws when an entry that starts arktype does not run `configure()` first. */
export function assertArkConfigFirst(entries: string[], read: (file: string) => string): void {
  const late = arkConfigOrder(entries, read).filter(
    (o) => o.firstArktype !== null && !o.configuredFirst,
  );
  if (late.length === 0) return;
  const lines = late.map((o) =>
    o.configured
      ? `  ${o.entry}: arktype's out/${o.firstArktype} runs before src/mcp/arkConfig.ts`
      : `  ${o.entry}: starts arktype (out/${o.firstArktype}) and never runs src/mcp/arkConfig.ts`,
  );
  throw new Error(
    `arktype starts up before its configuration in ${late.length} entr${late.length === 1 ? "y" : "ies"}; ` +
      `import "#app/mcp/arkConfig" first in each:\n${lines.join("\n")}`,
  );
}
