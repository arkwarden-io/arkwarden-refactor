/**
 * `DEFAULT_ALLOWED_PATHS` against the scanner's `isTerraformFile`: the write
 * allow-list must admit exactly the files the fix loop is handed.
 */

import { isPathAllowed } from "@arkwarden/sandbox/glob";
import { describe, expect, it } from "vitest";
import { DEFAULT_ALLOWED_PATHS } from "#app/mcp/guardrails";
import { isTerraformFile } from "#app/mcp/terraform/types";

describe("isTerraformFile ↔ DEFAULT_ALLOWED_PATHS (the #13h(a) invariant)", () => {
  /**
   * These two lists decide different halves of the same question and are
   * written in different files: `isTerraformFile` admits a concern to the fix
   * loop, `DEFAULT_ALLOWED_PATHS` decides whether the resulting edit survives
   * the push guard. Drift between them is silent and asymmetric —
   *
   *   - admitted but not writable → the fixer burns its attempts editing a file
   *     the push then refuses, and the run fails at the very end;
   *   - writable but not admitted → the concern is dropped before the fix loop
   *     ever sees it (the exact defect #13h(a) recorded for `.tofu`).
   *
   * So the agreement is asserted mechanically, with the SAME glob matcher the
   * guardrail uses, rather than left to two comments that ask each other to
   * stay in step.
   */
  const DIALECT_EXTS = [".tf", ".tfvars", ".tofu"] as const;

  it("admits exactly the extensions the default write allow-list permits", () => {
    for (const ext of DIALECT_EXTS) {
      const file = `envs/prod/main${ext}`;
      expect(isTerraformFile(file), `${ext} must reach the fix loop`).toBe(true);
      expect(
        isPathAllowed(file, [...DEFAULT_ALLOWED_PATHS]),
        `${ext} is admitted, so the push guard must allow writing it`,
      ).toBe(true);
    }
  });

  it("still refuses everything that is not Terraform-dialect source", () => {
    // The widening is one file class, not an opening. These are the near-misses
    // most likely to creep in: generated JSON variants the block scanner cannot
    // read, the query language, lockfiles, and plain repo content.
    for (const file of [
      "main.tf.json",
      "terraform.tfvars.json",
      "discover.tfquery.hcl",
      ".terraform.lock.hcl",
      "README.md",
      ".github/workflows/ci.yml",
      "src/index.ts",
    ]) {
      expect(isTerraformFile(file), `${file} must not reach the fix loop`).toBe(false);
      expect(
        isPathAllowed(file, [...DEFAULT_ALLOWED_PATHS]),
        `${file} must not be writable by default`,
      ).toBe(false);
    }
  });
});
