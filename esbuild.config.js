// @ts-check

import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { build } from "esbuild";
import { assertArkConfigFirst } from "./scripts/arkConfigOrder.ts";
import { assertNoDuplicatedBundle } from "./scripts/bundleDuplication.ts";

const pkg = JSON.parse(readFileSync("package.json", "utf-8"));

rmSync("./dist", { recursive: true, force: true });
mkdirSync("./dist", { recursive: true });

/**
 * @type {import("esbuild").BuildOptions}
 */
const sharedConfig = {
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  minify: false,
  sourcemap: false,
  // Bundle all dependencies — the GitHub Actions runtime has no node_modules.
  // EXCEPTION: these three are optional schema-adapter peers that `xsschema`
  // (reached via fastmcp's `toJsonSchema`) lazily imports ONLY for projects that
  // validate with valibot / effect-schema / sury. ArkWarden validates with
  // arktype, so they are never loaded at runtime; marking them external stops
  // esbuild from trying to bundle (and failing to resolve) adapter code nothing
  // here uses. They are intentionally NOT declared as dependencies for the same
  // reason — adding them would pull unused, unresolved optional adapters.
  external: ["@valibot/to-json-schema", "effect", "sury"],
  // Provide a proper require shim for CommonJS modules bundled into ESM
  // We use a unique variable name to avoid conflicts with bundled imports
  banner: {
    js: `import { createRequire as __createRequire } from 'module'; import { fileURLToPath as __fileURLToPath } from 'url'; import { dirname as __dirnameFn } from 'path'; const require = __createRequire(import.meta.url); const __filename = __fileURLToPath(import.meta.url); const __dirname = __dirnameFn(__filename);`,
  },
  // Enable tree-shaking to remove unused code.
  //
  // DO NOT add `"sideEffects": false` to package.json to "improve" this. src/mcp/
  // server.ts relies on the bare import `import "#app/mcp/arkConfig"` to configure
  // arktype before any schema is built; a blanket sideEffects:false makes esbuild
  // drop that import (it warns `ignored-bare-import`, then builds "successfully"),
  // shipping a bundle whose arktype config never runs. If tree-shaking the library
  // entry ever matters, declare the side-effectful modules explicitly instead of
  // asserting the whole package is pure.
  treeShaking: true,
  // Drop console statements in production (but keep for debugging)
  drop: [],
};

// Build the CLI (published to npm, used by npx) and the two library entrypoints
// in ONE build with code splitting. They share almost their whole module graph,
// so as separate bundles each carried a full copy: the tarball every action run
// downloads held the same 13.8 MB twice. Shared code now lives in
// `dist/chunk-<hash>.js`, kept flat in `dist/` so `import.meta.url`-relative
// lookups (the bundled skills) resolve the same from every file.
//
// Inherits sharedConfig.target ("node24") — the engines.node floor + the action
// runtime baseline; keep all three in lockstep if it ever changes.
const result = await build({
  ...sharedConfig,
  entryPoints: {
    cli: "./src/cli.ts",
    index: "./src/index.ts",
    internal: "./src/internal/index.ts",
  },
  outdir: "./dist",
  entryNames: "[name]",
  chunkNames: "chunk-[hash]",
  splitting: true,
  metafile: true,
  define: {
    // read by src/utils/cliVersion.ts; `process.env.CLI_VERSION` never matched, the engine reads env by name
    __CLI_VERSION__: JSON.stringify(pkg.version),
  },
});

// A shared module must be bundled once, not once per entry (see scripts/bundleDuplication.ts).
assertNoDuplicatedBundle(result.metafile);
for (const [output, { imports }] of Object.entries(result.metafile.outputs)) {
  if (imports.some((i) => i.path === "dist/cli.js")) {
    throw new Error(`${output} imports the CLI entry, which is renamed to cli.mjs after the build`);
  }
}

// arktype reads its config when it builds its scopes, so src/mcp/arkConfig.ts must run before
// arktype starts up in every entry (see scripts/arkConfigOrder.ts).
assertArkConfigFirst(
  Object.entries(result.metafile.outputs)
    .filter(([, output]) => output.entryPoint)
    .map(([file]) => file),
  (file) => readFileSync(file, "utf8"),
);

// esbuild gives every entry the same extension, but `bin` points at `cli.mjs`.
// Nothing imports the CLI entry (it is an entry, not shared code), so renaming it
// cannot break a chunk's import. Strip any shebang esbuild kept, then prepend ours
// (the banner can't guarantee line 1 placement).
const cliPath = "./dist/cli.mjs";
const cliContent = readFileSync("./dist/cli.js", "utf8");
writeFileSync(
  cliPath,
  `#!/usr/bin/env node\n${cliContent.startsWith("#!") ? cliContent.slice(cliContent.indexOf("\n") + 1) : cliContent}`,
);
rmSync("./dist/cli.js");

// copy bundled SKILL.md files into dist/ so the npm-published runtime can read
// them via readFileSync. source-mode runs (ARKWARDEN_FORCE_LOCAL_CLI=1) read
// directly from src/skills/ instead. see src/utils/prompt/skills.ts.
cpSync("./src/skills", "./dist/skills", { recursive: true });

console.log("» build completed successfully");
