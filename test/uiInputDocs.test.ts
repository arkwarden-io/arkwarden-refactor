import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import {
  type ActionInputRow,
  type ActionOutputRow,
  actionRows,
  UI_MANIFEST_PATH,
} from "../scripts/generate-ui-inputs.ts";
import { describeWithSibling } from "./siblings.ts";

// Drift guard for the infraweaver-ui website's action-inputs data module. The
// website is a separate, independently-deployed repo, so this test only runs
// when it's checked out as a sibling (../infraweaver-ui) — i.e. local dev, where
// action.yml is actually edited, and in CI, which checks the sibling out and sets
// CROSS_REPO_REQUIRED=1 (a missing sibling is then a failure, not a skip). Without
// either it SKIPS, and the report says so.
// Failing here means: run `pnpm docs:ui-inputs` and commit the infraweaver-ui file.
//
// This compares the DATA the module exports, not the file's bytes. The website
// repo formats the generated file with its own Prettier setup, which reflows the
// long description strings; that is not drift, and asserting on it produced a
// permanently-red guard that told us nothing about whether the table was
// correct. What matters is that the website lists exactly the inputs and outputs
// action.yml declares, in order, with the same text.

describeWithSibling("infraweaver-ui generated-manifest.ts", UI_MANIFEST_PATH, () => {
  it("declares exactly the inputs and outputs action.yml does", async () => {
    // Dynamic, URL-form import: the path is outside this project and contains
    // Next.js route segments ([locale], (marketing)), so it can't be a static
    // specifier — and a static one would break the whole file in CI, where the
    // sibling doesn't exist.
    const committed = (await import(pathToFileURL(UI_MANIFEST_PATH).href)) as {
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
