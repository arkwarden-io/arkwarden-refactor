import { describe, expect, it } from "vitest";
import { parseToolSelection } from "#app/utils/prompt/toolSelection";
import { OPENTOFU_MCP_URL, resolveOpenTofuMcp } from "#app/utils/setup/opentofuMcp";

describe("resolveOpenTofuMcp", () => {
  it("is disabled by default (licence-gated, opt-in)", () => {
    expect(resolveOpenTofuMcp({})).toEqual({ kind: "disabled" });
    expect(resolveOpenTofuMcp({ opentofuMcp: false })).toEqual({ kind: "disabled" });
  });

  it("resolves the hosted endpoint when the dedicated flag is set", () => {
    expect(resolveOpenTofuMcp({ opentofuMcp: true })).toEqual({
      kind: "available",
      url: OPENTOFU_MCP_URL,
    });
  });

  it("resolves when opted in via tools_enabled (named or aliased)", () => {
    expect(resolveOpenTofuMcp({ toolsEnabled: parseToolSelection("opentofu_mcp") }).kind).toBe(
      "available",
    );
    expect(resolveOpenTofuMcp({ toolsEnabled: parseToolSelection("tofu-mcp") }).kind).toBe(
      "available",
    );
  });

  it("an explicit -opentofu_mcp in tools_enabled overrides the dedicated flag (off wins)", () => {
    expect(
      resolveOpenTofuMcp({ opentofuMcp: true, toolsEnabled: parseToolSelection("-opentofu_mcp") })
        .kind,
    ).toBe("disabled");
  });

  it("points at OpenTofu's first-party HTTPS endpoint (no credentials in the URL)", () => {
    expect(OPENTOFU_MCP_URL).toMatch(/^https:\/\/mcp\.opentofu\.org\//);
    expect(OPENTOFU_MCP_URL).not.toMatch(/token|key|secret|@/i);
  });
});
