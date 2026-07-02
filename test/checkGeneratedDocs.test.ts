import { describe, expect, it } from "vitest";
import { collectDocDrift } from "../scripts/check-generated-docs.ts";

// Guards the aggregate CI doc-staleness gate (`pnpm check:docs`). The per-doc
// vitest tests (inputDocs/modelDocs/securityDocs) assert each render; this
// asserts the consolidated checker the CI step actually runs, and that it can
// detect drift (so a false "passed" can't slip through).
describe("check:docs (generated-docs gate)", () => {
  it("reports no drift for the committed docs", () => {
    // Empty on the committed tree — otherwise CI's `pnpm check:docs` fails and
    // the fix is to run the named `pnpm docs:*` regenerator and commit.
    expect(collectDocDrift().map((d) => d.path)).toEqual([]);
  });

  it("flags a doc whose render no longer matches the committed bytes", () => {
    const drift = collectDocDrift([
      {
        path: "docs/security-model.md",
        render: () => "clearly not the committed content",
        regenerate: "pnpm docs:security",
      },
    ]);
    expect(drift.map((d) => d.path)).toEqual(["docs/security-model.md"]);
  });
});
