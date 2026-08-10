import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type ActionInputRow,
  type ActionOutputRow,
  actionRows,
  UI_MANIFEST_PATH,
} from "../scripts/generate-ui-inputs.ts";

// Drift guard for the infraweaver-ui website's action-inputs data module. The
// website is a separate, independently-deployed repo, so this test only runs
// when it's checked out as a sibling (../infraweaver-ui) — i.e. local dev, where
// action.yml is actually edited. It SKIPS in the engine's isolated CI (no
// sibling), which is the honest limit of a cross-repo guarantee: enforce it
// where both repos live together and the edit is made.
// Failing here means: run `pnpm docs:ui-inputs` and commit the infraweaver-ui file.
//
// This compares the DATA the module exports, not the file's bytes. The website
// repo formats the generated file with its own Prettier setup, which reflows the
// long description strings; that is not drift, and asserting on it produced a
// permanently-red guard that told us nothing about whether the table was
// correct. What matters is that the website lists exactly the inputs and outputs
// action.yml declares, in order, with the same text.
const siblingPresent = existsSync(UI_MANIFEST_PATH);

describe.skipIf(!siblingPresent)("infraweaver-ui generated-manifest.ts", () => {
  it("declares exactly the inputs and outputs action.yml does", async () => {
    // Dynamic, URL-form import: the path is outside this project and contains
    // Next.js route segments ([locale], (marketing)), so it can't be a static
    // specifier — and a static one would break the whole file in CI, where the
    // sibling doesn't exist.
    const committed = (await import(
      pathToFileURL(UI_MANIFEST_PATH).href
    )) as {
      ACTION_INPUTS: ActionInputRow[];
      ACTION_OUTPUTS: ActionOutputRow[];
    };
    const expected = actionRows();

    expect(
      committed.ACTION_INPUTS,
      "infraweaver-ui action-inputs manifest is stale — run `pnpm docs:ui-inputs` and commit the infraweaver-ui file.",
    ).toEqual(expected.inputs);
    expect(
      committed.ACTION_OUTPUTS,
      "infraweaver-ui action-outputs manifest is stale — run `pnpm docs:ui-inputs` and commit the infraweaver-ui file.",
    ).toEqual(expected.outputs);
  });
});

// A visible marker so a skipped run isn't mistaken for a passing guarantee.
describe("infraweaver-ui manifest drift guard", () => {
  it(
    siblingPresent
      ? "ran against the sibling checkout"
      : "skipped (no ../infraweaver-ui sibling)",
    () => {
      expect(typeof siblingPresent).toBe("boolean");
    },
  );
});
