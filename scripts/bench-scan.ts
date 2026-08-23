/**
 * Benchmark the native scan: `pnpm bench:scan`.
 *
 * The COMPANION to `nativeScan.perf.test.ts`, not a substitute for it. That test
 * guards the property in CI and does it with counters, because counters are the
 * same on every machine. This prints wall-clock, because when you are actually
 * optimising something you need to know whether the work you removed was the
 * work that cost anything — and a count cannot tell you that.
 *
 * Read the two numbers together. `chars parsed` is the honest, reproducible
 * measure of work done; the milliseconds next to it are this machine, right now,
 * with whatever else it is doing. Wall-clock here has been observed to vary
 * nearly 3x run to run on a loaded laptop, so the report prints min and median
 * over several iterations rather than a single figure, and you should believe
 * the min over the mean.
 *
 *   pnpm bench:scan                  # default estate
 *   pnpm bench:scan --dirs 40 --files 10 --resources 25 --iterations 15
 *   pnpm bench:scan --keep           # leave the generated tree on disk
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { writeSyntheticTree } from "#app/mcp/terraform/__fixtures__/syntheticTree";
import { clearHclParseCache, hclParseStats, resetHclParseStats } from "#app/mcp/terraform/hcl";
import { scanNative } from "#app/mcp/terraform/nativeScan";
import { readTfTree } from "#app/mcp/terraform/tree";

const { values } = parseArgs({
  options: {
    dirs: { type: "string", default: "40" },
    files: { type: "string", default: "10" },
    resources: { type: "string", default: "25" },
    iterations: { type: "string", default: "9" },
    keep: { type: "boolean", default: false },
  },
});

const iterations = Number(values.iterations);
const root = mkdtempSync(join(tmpdir(), "iw-bench-"));

function quantile(sorted: number[], p: number): number {
  return sorted[Math.floor(p * (sorted.length - 1))] as number;
}

try {
  const treeChars = writeSyntheticTree(root, {
    dirs: Number(values.dirs),
    filesPerDir: Number(values.files),
    resourcesPerFile: Number(values.resources),
  });
  const tree = readTfTree(root);
  console.log(
    `tree: ${tree.files.length} files, ${(treeChars / 1e6).toFixed(2)} M chars` +
      `${tree.truncated ? " (TRUNCATED — raise the walk bounds to benchmark this size)" : ""}`,
  );

  // Warm the JIT before measuring; the first scan of a process is dominated by
  // compilation and is not the number anyone is trying to improve.
  for (let i = 0; i < 2; i++) scanNative(root, { tree: readTfTree(root) });

  const wall: number[] = [];
  let concerns = 0;
  let cold = hclParseStats();
  for (let i = 0; i < iterations; i++) {
    // Each iteration is a COLD scan: a fresh read gives fresh string instances,
    // so no iteration is subsidised by the previous one's memo. This measures a
    // first scan of a tree, which is the case that dominates a real run.
    clearHclParseCache();
    const fresh = readTfTree(root);
    resetHclParseStats();
    const started = performance.now();
    const out = scanNative(root, { tree: fresh });
    wall.push(performance.now() - started);
    concerns = out.concerns.length;
    cold = hclParseStats();
  }

  const sorted = [...wall].sort((a, b) => a - b);
  console.log(`concerns: ${concerns}`);
  console.log(
    `wall: min ${quantile(sorted, 0).toFixed(0)} ms, ` +
      `median ${quantile(sorted, 0.5).toFixed(0)} ms, ` +
      `max ${quantile(sorted, 1).toFixed(0)} ms  (${iterations} cold scans)`,
  );
  console.log(
    `parses: ${cold.hits + cold.misses} calls, ` +
      `${cold.hits} hit (${((100 * cold.hits) / (cold.hits + cold.misses)).toFixed(1)}%), ` +
      `${cold.misses} walked`,
  );
  console.log(
    `chars parsed: ${(cold.charsParsed / 1e6).toFixed(2)} M ` +
      `(${(cold.charsParsed / treeChars).toFixed(2)}x tree)`,
  );
  console.log(
    `braces walked: ${(cold.bracesWalked / 1e6).toFixed(2)} M ` +
      `(${(cold.bracesWalked / treeChars).toFixed(2)}x tree)`,
  );
  console.log(`heap after: ${(process.memoryUsage().heapUsed / 1e6).toFixed(1)} MB`);

  if (values.keep) console.log(`tree kept at ${root}`);
} finally {
  if (!values.keep) rmSync(root, { recursive: true, force: true });
}
