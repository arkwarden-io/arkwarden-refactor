// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { modes } from "./index.ts";

describe("Anthropic provider review rule", () => {
  it.each(["Review", "IncrementalReview", "TerraformCodeReview"])(
    "%s checks the provider's four documented risks",
    (name) => {
      const prompt = modes.find((m) => m.name === name)?.prompt ?? "";
      for (const needle of [
        "anthropic_beta_vault_credential",
        "token inside an MCP server URL",
        "without `ephemeral = true`",
        "committed `.terraform.lock.hcl`",
      ]) {
        expect(prompt).toContain(needle);
      }
    },
  );
});
