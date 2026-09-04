import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Ratchet on the unused-export backlog.
 *
 * `knip.json` excludes the `exports` / `types` categories from `pnpm knip`, and
 * that exclusion is deliberate: the backlog was hundreds of symbols when this
 * landed (29 after the 2026-09 sweep), mostly types and constants held for tests
 * or for the internal API surface, and flipping the
 * main gate to fail-on-any would red-wall every unrelated PR on day one — which is
 * how a tool gets routed around rather than used.
 *
 * But a blanket exclusion measures nothing, so the backlog grew unobserved. This
 * gate restores the drift signal without the red wall: the counts knip reports for
 * those categories are compared against a committed baseline, and ONLY AN INCREASE
 * fails. The backlog can shrink freely — a shrink is reported, never punished —
 * and it cannot grow silently.
 *
 * Counts, not a symbol list, on purpose. A per-symbol baseline churns on every
 * rename and file move, and that diff noise is what makes a checked-in list stop
 * being read. Lowering a count is `--update`; raising one is a hand edit to the
 * JSON with a `note`, which is the review conversation this gate exists to force.
 * `--update` refuses to raise, so the easy path is only ever downward.
 *
 *   node scripts/check-unused-exports.ts            — CI gate
 *   node scripts/check-unused-exports.ts --update   — ratchet the baseline DOWN
 */

/** the knip categories this ratchet measures — the ones `knip.json` excludes. */
const CATEGORIES = ["exports", "types", "nsExports", "nsTypes"] as const;

type Category = (typeof CATEGORIES)[number];
type Counts = Record<Category, number>;

interface Baseline extends Partial<Counts> {
  /** why the numbers are what they are; required when a count is RAISED. */
  note?: string;
}

/** one entry of knip's `--reporter json` output. */
interface KnipFileIssues {
  file: string;
  exports?: { name: string }[];
  types?: { name: string }[];
  nsExports?: { name: string }[];
  nsTypes?: { name: string }[];
}

const baselineUrl = new URL("../knip-baseline.json", import.meta.url);
const knipBin = fileURLToPath(new URL("../node_modules/knip/bin/knip.js", import.meta.url));

/** total per category, plus a `category file#name` line per symbol for the
 *  failure report (sorted, so the output is stable run to run). */
function tallyIssues(issues: KnipFileIssues[]): {
  counts: Counts;
  symbols: Record<Category, string[]>;
} {
  const counts: Counts = { exports: 0, types: 0, nsExports: 0, nsTypes: 0 };
  const symbols: Record<Category, string[]> = {
    exports: [],
    types: [],
    nsExports: [],
    nsTypes: [],
  };
  for (const entry of issues) {
    for (const category of CATEGORIES) {
      for (const symbol of entry[category] ?? []) {
        counts[category] += 1;
        symbols[category].push(`${entry.file}#${symbol.name}`);
      }
    }
  }
  for (const category of CATEGORIES) symbols[category].sort();
  return { counts, symbols };
}

/**
 * Run knip for the excluded categories only. `--include` re-enables them over
 * `knip.json`'s `exclude`, and `--no-exit-code` keeps a non-empty report from
 * being mistaken for a crash — this gate, not knip, decides what fails.
 */
function runKnip(): KnipFileIssues[] {
  const result = spawnSync(
    process.execPath,
    [
      knipBin,
      "--include",
      CATEGORIES.join(","),
      "--no-exit-code",
      "--reporter",
      "json",
      "--no-progress",
    ],
    { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf-8", maxBuffer: 64e6 },
  );
  if (result.status !== 0 || !result.stdout) {
    console.error(result.stderr || "knip produced no output");
    throw new Error(`knip exited with status ${result.status}`);
  }
  return JSON.parse(result.stdout).issues as KnipFileIssues[];
}

const total = (c: Partial<Counts>): number => CATEGORIES.reduce((sum, k) => sum + (c[k] ?? 0), 0);

function readBaseline(): Baseline {
  return JSON.parse(readFileSync(baselineUrl, "utf-8")) as Baseline;
}

/** Rewrite the baseline, keeping `note` first so the file reads as prose then
 *  numbers. Only ever called with counts that are not higher than the current. */
function updateBaseline(counts: Counts, note: string | undefined): void {
  const next = { ...(note === undefined ? {} : { note }), ...counts };
  writeFileSync(baselineUrl, `${JSON.stringify(next, null, 2)}\n`);
}

function checkUnusedExports(): void {
  const baseline = readBaseline();
  const { counts, symbols } = tallyIssues(runKnip());
  const now = total(counts);
  const before = total(baseline);

  const grown = CATEGORIES.filter((c) => counts[c] > (baseline[c] ?? 0));
  const shrunk = CATEGORIES.filter((c) => counts[c] < (baseline[c] ?? 0));
  const summary = (c: Category) => `${c}: ${baseline[c] ?? 0} -> ${counts[c]}`;

  if (process.argv.includes("--update")) {
    if (grown.length > 0) {
      console.error(
        "unused-exports baseline: refusing to raise. `--update` only ratchets DOWN.\n" +
          `  ${grown.map(summary).join(", ")}\n` +
          "If the increase is deliberate, edit knip-baseline.json by hand and say why in `note`.",
      );
      process.exit(1);
    }
    updateBaseline(counts, baseline.note);
    console.log(
      before === now
        ? `unused-exports baseline already at ${now}`
        : `unused-exports baseline lowered by ${before - now} to ${now} — commit knip-baseline.json`,
    );
    return;
  }

  if (grown.length > 0) {
    console.error(
      `unused-exports ratchet failed: the backlog grew by ${now - before} (${before} -> ${now}).`,
    );
    for (const category of grown) console.error(`- ${summary(category)}`);
    console.error(
      "\nSomething is exported that nothing imports. Two honest ways forward:\n" +
        "  1. Remove it — drop the `export` keyword, or delete the symbol if it has no\n" +
        "     caller at all. This is the usual fix and needs no baseline change.\n" +
        "  2. Move the baseline deliberately — if the export has to exist unused (a test\n" +
        "     seam, a published API surface), raise its count in knip-baseline.json and\n" +
        "     say why in the `note` field, so the next reader sees the reason.\n" +
        "\nEvery unused symbol knip reports in the grown categories, so you can find yours:",
    );
    for (const category of grown) {
      for (const symbol of symbols[category]) console.error(`  ${category} ${symbol}`);
    }
    process.exit(1);
  }

  // A shrink is the outcome this gate wants and is NEVER a failure. It is still
  // worth saying out loud: until the baseline records the smaller number, the
  // win can be silently given back by a later PR.
  if (shrunk.length > 0) {
    console.log(
      `unused-exports ratchet passed — the backlog SHRANK by ${before - now} (${before} -> ${now}).\n` +
        `  ${shrunk.map(summary).join(", ")}\n` +
        "Lock the win in so it can't be given back:\n" +
        "  pnpm check:unused-exports --update   (then commit knip-baseline.json)",
    );
    return;
  }

  console.log(`unused-exports ratchet passed (${now} at baseline)`);
}

checkUnusedExports();
