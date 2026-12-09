import { describe, expect, it } from "vitest";
import { blobIdsFromRawDiff } from "#app/mcp/partialClone";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const ZERO = "0".repeat(40);

/** `git diff-tree -r --raw -z` */
const raw = (...entries: Array<[string, string]>) =>
  entries.map(([meta, path]) => `${meta}\0${path}\0`).join("");

describe("blobIdsFromRawDiff", () => {
  const diff = raw(
    [`:100644 100644 ${A} ${B} M`, "d/b.tf"],
    [`:000000 100644 ${ZERO} ${C} A`, "a.tf"],
    [`:100644 000000 ${C} ${ZERO} D`, "gone.tf"],
  );

  it("names the new side of each change, and not an absent one", () => {
    expect(blobIdsFromRawDiff(diff, false)).toEqual([B, C]);
  });

  it("names both sides when a diff is to be computed", () => {
    expect(blobIdsFromRawDiff(diff, true)).toEqual([A, B, C, C]);
  });

  it("leaves out a submodule's commit, which is no blob", () => {
    const withModule = raw([`:160000 160000 ${A} ${B} M`, "vendor/mod"]);
    expect(blobIdsFromRawDiff(withModule, true)).toEqual([]);
  });

  it("reads a path that looks like an entry as the path it is", () => {
    const tricky = raw([`:100644 100644 ${A} ${B} M`, `:100644 100644 ${C} ${C} M`]);
    expect(blobIdsFromRawDiff(tricky, false)).toEqual([B]);
  });

  it("is empty for no diff", () => {
    expect(blobIdsFromRawDiff("", true)).toEqual([]);
  });
});
