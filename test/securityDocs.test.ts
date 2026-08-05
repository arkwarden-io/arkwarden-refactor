import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderSecurityModelDoc } from "../scripts/generate-security-docs.ts";

// Drift guard for docs/security-model.md: the file is generated from the
// guardrail SOURCE (src/mcp/guardrails.ts — allow-lists, guarded modes), so any
// guardrail change must ship with a regenerated doc.
// Failing here means: run `pnpm docs:security` and commit the result.
describe("docs/security-model.md", () => {
  it("matches a fresh render of the guardrail source", () => {
    const committed = readFileSync(
      new URL("../docs/security-model.md", import.meta.url),
      "utf-8",
    )
      // normalize CRLF so a Windows checkout (or core.autocrlf) can't fail the diff
      .replaceAll("\r\n", "\n");
    expect(
      committed,
      "docs/security-model.md is stale — regenerate with `pnpm docs:security` and commit it.",
    ).toBe(renderSecurityModelDoc());
  });

  it("keeps the load-bearing buyer-facing claims", () => {
    const doc = renderSecurityModelDoc();
    // the OIDC / no-credential-store posture (the Infracodebase counter).
    expect(doc).toContain("Infraweaver never holds cloud credentials");
    expect(doc).toContain("GitHub OIDC");
    // fail-closed guardrails + the real allow-lists.
    expect(doc).toContain("fail **closed**");
    expect(doc).toContain("`**/*.tf`");
    expect(doc).toContain("`modules/**/README.md`");
    // signed evidence + supply chain.
    expect(doc).toContain("Ed25519");
    expect(doc).toContain("infraweaver.cdx.json");
    expect(doc).toContain("conftest");
  });
});
