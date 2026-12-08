import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { inputDefault, renderActionInputDocs } from "../scripts/generate-input-docs.ts";

// Drift guard for docs/action-inputs.md: the file is generated from action.yml,
// so any manifest change (new input, default change, description edit) must
// ship with a regenerated doc.
// Failing here means: run `pnpm docs:inputs` and commit the result.
describe("docs/action-inputs.md", () => {
  it("matches a fresh render of action.yml", () => {
    const committed = readFileSync(new URL("../docs/action-inputs.md", import.meta.url), "utf-8")
      // normalize CRLF so a Windows checkout (or core.autocrlf) can't fail the diff
      .replaceAll("\r\n", "\n");
    expect(
      committed,
      "docs/action-inputs.md is stale — regenerate with `pnpm docs:inputs` and commit it.",
    ).toBe(renderActionInputDocs());
  });

  it("never leaves a Default cell blank", () => {
    const inputsSection = renderActionInputDocs().split("## Outputs")[0] ?? "";
    const rows = inputsSection.split("\n").filter((line) => /^\| `[a-z_]+` \|/.test(line));
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const [name, , defaultCell] = row.replace(/^\| /, "").split(" | ");
      expect(defaultCell?.trim(), `${name} has no default text`).toMatch(/^(none|`.+`)$/);
    }
  });

  it("reads defaults from the manifest field first, then the description's Default sentence", () => {
    expect(inputDefault({ default: "main", description: "Default: x." })).toBe("main");
    expect(inputDefault({ description: "Limit. Default: 10000000. Set 0 to disable." })).toBe(
      "10000000",
    );
    expect(inputDefault({ description: "Default: restricted (safe by default; opt in)." })).toBe(
      "restricted",
    );
    expect(inputDefault({ description: "Globs. Default: **/*.tf,**/*.tfvars." })).toBe(
      "**/*.tf,**/*.tfvars",
    );
    expect(inputDefault({ description: "Default: unset (the defaults only)." })).toBe("none");
    expect(inputDefault({ description: "No default stated." })).toBe("none");
    expect(inputDefault({})).toBe("none");
  });
});
