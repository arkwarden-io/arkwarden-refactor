// SPDX-License-Identifier: AGPL-3.0-only
// stdlib only: on `src/entry.ts`'s import graph, which runs before any node_modules exists.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * The script behind `npm` or `npx` for this node, to run as `node <script>`. Some self-hosted
 * runners hold `bin/npm` and `bin/npx` as copies rather than links: a copy's `require("../lib/cli.js")`
 * resolves against `bin/` and fails, while the script at its real path loads. `undefined` where
 * node ships no npm in that place (Windows, some distribution builds): use the one on PATH.
 */
export function bundledNpmCli(name: "npm" | "npx"): string | undefined {
  const cli = join(dirname(process.execPath), "../lib/node_modules/npm/bin", `${name}-cli.js`);
  return existsSync(cli) ? cli : undefined;
}
