/**
 * The native pack's SCANNING BUDGET, as a test.
 *
 * WHAT THIS GUARDS. Nine scanners run over one tree, each written against a
 * file's text and each entitled to ask its own question of it. Nothing in the
 * type system, the registry invariant, or any other test notices when a tenth
 * question is added — or when an existing scanner starts asking its question a
 * second time — and the cost of that is paid on every `terraform_scan`, on every
 * customer's estate, invisibly. This is the only test that would go red.
 *
 * WHY A RATIO AND NOT A CLOCK. Wall-clock on a shared CI runner varies by more
 * than a regression would: measured on this repo's own machine, the same scan
 * ranged 700–1900 ms while the work it did was byte-for-byte identical. A timing
 * assertion loose enough not to flake there is loose enough to miss a doubling.
 * Characters walked is exact, identical on every machine and every run, and is
 * the quantity that actually drives the cost.
 *
 * The number is expressed as a MULTIPLE OF THE TREE — "the pack reads the estate
 * about six times over" — so it stays meaningful when the fixture's size changes
 * and states the property in the terms someone reasoning about a big monorepo
 * would use.
 *
 * WHEN THIS GOES RED. Either a pass was added, or the memo stopped working.
 * Both are real and both want a human: raising the ceiling is occasionally the
 * right answer (a genuinely new rule that needs a keyword set nobody else asks
 * for), but it should be a decision, with the new number written down here,
 * rather than a silent drift. Do not raise it to make a red run green without
 * knowing which of the two happened.
 *
 * NEVER SATISFY THIS TEST BY ANALYSING LESS. It is a budget on REDUNDANT work —
 * the same text walked twice for the same answer — and nothing else. A rule that
 * needs to look at the tree is not the problem this guards against; a rule that
 * looks at it a second time because nobody noticed the first is. If a new check
 * genuinely requires another pass, the correct response is to raise the ceiling
 * and record why, never to drop, narrow, or weaken the check. A scan that is
 * fast because it stopped looking is the worst outcome available here, and it
 * would pass every assertion in this file.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { writeSyntheticTree } from "#app/mcp/terraform/__fixtures__/syntheticTree";
import {
  clearHclParseCache,
  hclParseStats,
  resetHclParseStats,
} from "#app/mcp/terraform/hcl";
import { scanNative } from "#app/mcp/terraform/nativeScan";
import { readTfTree, type SourceTree } from "#app/mcp/terraform/tree";

/**
 * The ceiling, in tree-multiples of text walked per scan.
 *
 * Measured at 5.83× when the memo landed (2026-08-22), against 13.43× without
 * it. The headroom to 7 absorbs fixture noise without absorbing a regression:
 * one more full pass over every file would land near 6.8×, and a lost memo
 * lands at 13×.
 */
const MAX_TREE_MULTIPLE = 7;

/**
 * The same ceiling for the innermost loop.
 *
 * Held separately because the two move independently: a new scanner asking a
 * keyword nobody else asks for raises `charsParsed` and barely touches this,
 * while a rule that starts brace-matching every body raises this and not that.
 * Measured at 1.82× (2026-08-22).
 */
const MAX_BRACE_MULTIPLE = 2.5;

/** The floor the memo must clear. At the time of writing it removes 81% of
 *  calls; well under that means the cache is not being consulted at all. */
const MIN_HIT_RATE = 0.6;

describe("native scan reads the tree a bounded number of times", () => {
  let dir: string;
  let treeChars: number;
  let tree: SourceTree;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "iw-perf-"));
    treeChars = writeSyntheticTree(dir);
    tree = readTfTree(dir);
  });

  it("walks the estate no more than a few times over in one cold scan", () => {
    // Cold: no memo carried in from another test, and the counters start at zero,
    // so what is measured is one scan's own work and nothing else.
    clearHclParseCache();
    resetHclParseStats();
    scanNative(dir, { tree });
    const { charsParsed } = hclParseStats();

    const multiple = charsParsed / treeChars;
    expect(
      multiple,
      `native pack walked ${multiple.toFixed(2)}x the tree (ceiling ${MAX_TREE_MULTIPLE}x) — ` +
        "a scanner has added a pass over every file, or the parse memo stopped working. " +
        "See this file's header before changing the ceiling.",
    ).toBeLessThan(MAX_TREE_MULTIPLE);
  });

  it("brace-matches each block body about once, not once per scanner", () => {
    clearHclParseCache();
    resetHclParseStats();
    scanNative(dir, { tree });
    const { bracesWalked } = hclParseStats();

    const multiple = bracesWalked / treeChars;
    expect(
      multiple,
      `brace matcher walked ${multiple.toFixed(2)}x the tree (ceiling ${MAX_BRACE_MULTIPLE}x) — ` +
        "block bodies are being re-matched. See this file's header before changing the ceiling.",
    ).toBeLessThan(MAX_BRACE_MULTIPLE);
  });

  it("serves most repeated parses from the memo rather than re-walking", () => {
    clearHclParseCache();
    resetHclParseStats();
    scanNative(dir, { tree });
    const { hits, misses } = hclParseStats();

    expect(hits + misses).toBeGreaterThan(0);
    const rate = hits / (hits + misses);
    expect(
      rate,
      `parse memo hit rate ${(rate * 100).toFixed(1)}% (floor ${MIN_HIT_RATE * 100}%) — ` +
        "the scanners' repeated questions are being re-parsed.",
    ).toBeGreaterThan(MIN_HIT_RATE);
  });

  it("does no parsing at all on an immediate re-scan of the same tree", () => {
    // The tree object is reused, so every file is the same string instance. This
    // is the `terraform_scan`-called-twice case, and it should touch no text.
    clearHclParseCache();
    scanNative(dir, { tree });
    resetHclParseStats();
    scanNative(dir, { tree });

    expect(hclParseStats().charsParsed).toBe(0);
  });

  it("re-parses an edited tree rather than serving the previous answer", () => {
    // The counterpart to the test above, and the reason the memo is keyed on
    // content: a scan after an edit must NOT be free.
    clearHclParseCache();
    scanNative(dir, { tree });
    const edited: SourceTree = {
      files: tree.files.map((f) => ({ ...f, hcl: `${f.hcl}\n# edited\n` })),
      truncated: tree.truncated,
      oversize: [],
    };
    resetHclParseStats();
    scanNative(dir, { tree: edited });

    expect(hclParseStats().charsParsed).toBeGreaterThan(0);
  });
});
