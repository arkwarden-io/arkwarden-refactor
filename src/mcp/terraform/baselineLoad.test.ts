import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadBaseline,
  loadBaselineWithMeta,
} from "#app/mcp/terraform/baseline";

/**
 * The file-reading half of the baseline gate. `baseline.test.ts` covers the pure
 * parse/delta/gate logic; this covers the disk path, which is what decides
 * whether a run gates on NEW findings or silently falls back to gating on the
 * whole backlog. Both loaders must fail SOFT (null) on absent/unreadable/
 * malformed input — never throw mid-scan.
 */
const BASELINE_FILENAME = ".infraweaver.baseline.json";
const dirs: string[] = [];

function tempRepo(contents?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-baseline-"));
  dirs.push(dir);
  if (contents !== undefined)
    writeFileSync(join(dir, BASELINE_FILENAME), contents, "utf-8");
  return dir;
}

afterEach(() => {
  while (dirs.length) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("loadBaseline", () => {
  it("reads the key set from a well-formed baseline", () => {
    const dir = tempRepo(
      JSON.stringify({ version: 1, created: "2026-01-01", keys: ["a", "b"] }),
    );
    expect(loadBaseline(dir)).toEqual(new Set(["a", "b"]));
  });

  it("returns null when the file is absent — an un-baselined repo is not an error", () => {
    expect(loadBaseline(tempRepo())).toBeNull();
  });

  it("returns null on malformed JSON rather than throwing mid-scan", () => {
    expect(loadBaseline(tempRepo("{not json"))).toBeNull();
  });

  it("returns null when `keys` is not an array (old/hand-edited file)", () => {
    expect(
      loadBaseline(tempRepo(JSON.stringify({ version: 1, keys: "nope" }))),
    ).toBeNull();
  });
});

describe("loadBaselineWithMeta", () => {
  it("returns the keys plus the created date used in the report label", () => {
    const dir = tempRepo(
      JSON.stringify({
        version: 1,
        created: "2026-06-16",
        keys: ["x", "y", "x"],
      }),
    );
    expect(loadBaselineWithMeta(dir)).toEqual({
      keys: new Set(["x", "y"]),
      created: "2026-06-16",
    });
  });

  it("reports created:null when the field is absent or not a string", () => {
    expect(
      loadBaselineWithMeta(
        tempRepo(JSON.stringify({ version: 1, keys: ["x"] })),
      ),
    ).toEqual({
      keys: new Set(["x"]),
      created: null,
    });
    expect(
      loadBaselineWithMeta(
        tempRepo(JSON.stringify({ version: 1, created: 7, keys: ["x"] })),
      ),
    ).toEqual({ keys: new Set(["x"]), created: null });
  });

  it("returns null for absent and for malformed files", () => {
    expect(loadBaselineWithMeta(tempRepo())).toBeNull();
    expect(loadBaselineWithMeta(tempRepo("{not json"))).toBeNull();
  });
});
