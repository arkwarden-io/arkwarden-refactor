import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  renderUiInputsModule,
  UI_MANIFEST_PATH,
} from "../scripts/generate-ui-inputs.ts";

// Drift guard for the infraweaver-ui website's action-inputs data module. The
// website is a separate, independently-deployed repo, so this test only runs
// when it's checked out as a sibling (../infraweaver-ui) — i.e. local dev, where
// action.yml is actually edited. It SKIPS in the engine's isolated CI (no
// sibling), which is the honest limit of a cross-repo guarantee: enforce it
// where both repos live together and the edit is made.
// Failing here means: run `pnpm docs:ui-inputs` and commit the infraweaver-ui file.
const siblingPresent = existsSync(UI_MANIFEST_PATH);

describe.skipIf(!siblingPresent)("infraweaver-ui generated-manifest.ts", () => {
  it("matches a fresh render of action.yml", () => {
    const committed = readFileSync(UI_MANIFEST_PATH, "utf-8").replaceAll(
      "\r\n",
      "\n",
    );
    expect(
      committed,
      "infraweaver-ui action-inputs manifest is stale — run `pnpm docs:ui-inputs` and commit the infraweaver-ui file.",
    ).toBe(renderUiInputsModule());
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
