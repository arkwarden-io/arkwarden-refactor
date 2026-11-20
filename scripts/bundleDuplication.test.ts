import { describe, expect, it } from "vitest";
import {
  assertNoDuplicatedBundle,
  type BundleMetafile,
  findDuplicatedInputs,
} from "./bundleDuplication.ts";

function meta(outputs: Record<string, Record<string, number>>): BundleMetafile {
  return {
    outputs: Object.fromEntries(
      Object.entries(outputs).map(([file, inputs]) => [
        file,
        {
          inputs: Object.fromEntries(
            Object.entries(inputs).map(([input, bytesInOutput]) => [input, { bytesInOutput }]),
          ),
        },
      ]),
    ),
  };
}

describe("bundle duplication guard", () => {
  it("accepts entries that share a module through one chunk", () => {
    const shared = meta({
      "dist/cli.js": { "src/cli.ts": 900 },
      "dist/index.js": { "src/index.ts": 400 },
      "dist/chunk-A.js": { "node_modules/undici/index.js": 2_000_000 },
    });
    expect(findDuplicatedInputs(shared)).toEqual([]);
    expect(() => assertNoDuplicatedBundle(shared)).not.toThrow();
  });

  it("rejects two entries that each carry a full copy of the same module graph", () => {
    const twice = meta({
      "dist/cli.mjs": { "node_modules/undici/index.js": 2_000_000, "src/cli.ts": 900 },
      "dist/index.js": { "node_modules/undici/index.js": 2_000_000, "src/index.ts": 400 },
    });
    expect(findDuplicatedInputs(twice)).toEqual([
      {
        input: "node_modules/undici/index.js",
        outputs: ["dist/cli.mjs", "dist/index.js"],
        extraBytes: 2_000_000,
      },
    ]);
    expect(() => assertNoDuplicatedBundle(twice)).toThrow(/undici/);
  });

  it("tolerates a tiny helper inlined into more than one entry", () => {
    const small = meta({
      "dist/cli.js": { "src/tiny.ts": 120 },
      "dist/index.js": { "src/tiny.ts": 120 },
    });
    expect(findDuplicatedInputs(small)).toHaveLength(1);
    expect(() => assertNoDuplicatedBundle(small)).not.toThrow();
  });

  it("ignores inputs that contribute no bytes to an output", () => {
    const empty = meta({
      "dist/cli.js": { "src/types.ts": 0 },
      "dist/index.js": { "src/types.ts": 0 },
    });
    expect(findDuplicatedInputs(empty)).toEqual([]);
  });
});
