import { readFileSync } from "node:fs";
import { modelAliases } from "@arkwarden/models/catalog";
import { describe, expect, it } from "vitest";
import { renderModelDocs } from "../scripts/generate-model-docs.ts";

// Drift guard for docs/models.md: the file is generated from the alias
// registry in @arkwarden/models/catalog, so any catalog change (new model, preferred
// flip, resolve bump, deprecation) must ship with a regenerated doc.
// Failing here means: run `pnpm docs:models` and commit the result.
describe("docs/models.md", () => {
  it("matches a fresh render of the model catalog", () => {
    const committed = readFileSync(new URL("../docs/models.md", import.meta.url), "utf-8")
      // normalize CRLF so a Windows checkout (or core.autocrlf) can't fail the diff
      .replaceAll("\r\n", "\n");
    expect(
      committed,
      "docs/models.md is stale — regenerate with `pnpm docs:models` and commit it.",
    ).toBe(renderModelDocs());
  });

  it("uses a preferred, visible, non-deprecated model in its examples", () => {
    const doc = renderModelDocs();
    const example = /\(e\.g\. `(anthropic\/[^`]+)`\)/.exec(doc)?.[1];
    const alias = modelAliases.find((a) => a.slug === example);
    expect(alias, `example slug ${example} is not in the catalog`).toBeDefined();
    expect(alias?.preferred).toBe(true);
    expect(alias?.hidden).toBeFalsy();
    expect(alias?.fallback).toBeUndefined();
    expect(doc).toContain(
      `BEDROCK_MODEL_ID: eu.anthropic.${alias?.resolve.replace("anthropic/", "")}`,
    );
  });
});
