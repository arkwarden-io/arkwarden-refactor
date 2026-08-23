import { describe, expect, it } from "vitest";
import {
  extractMcpToolRefs,
  findDanglingPromptToolRefs,
  formatMcpToolRef,
  infraweaverMcpName,
} from "#app/external";

describe("formatMcpToolRef", () => {
  it("formats claude tool refs with the mcp__ prefix", () => {
    expect(formatMcpToolRef("claude", "select_mode")).toBe("mcp__infraweaver__select_mode");
  });

  it("formats opencode tool refs with the server-name prefix", () => {
    expect(formatMcpToolRef("opencode", "select_mode")).toBe("infraweaver_select_mode");
  });

  it("uses the shared mcp server name constant", () => {
    expect(formatMcpToolRef("claude", "push_branch")).toBe(
      `mcp__${infraweaverMcpName}__push_branch`,
    );
  });
});
describe("extractMcpToolRefs", () => {
  it("finds opencode-style refs", () => {
    expect(
      extractMcpToolRefs("opencode", "call infraweaver_select_mode then infraweaver_scan"),
    ).toEqual(["select_mode", "scan"]);
  });

  it("finds claude-style refs", () => {
    expect(extractMcpToolRefs("claude", "call mcp__infraweaver__select_mode")).toEqual([
      "select_mode",
    ]);
  });

  // upstream #1236: without a leading token boundary the opencode prefix also
  // matches INSIDE a claude-style ref and captures `_select_mode`, which is
  // never a registered name — so a prompt carrying the other dialect reported
  // drift that did not exist and failed every run on the repo.
  it("does not match the opencode prefix inside a claude-style ref", () => {
    expect(extractMcpToolRefs("opencode", "see mcp__infraweaver__select_mode")).toEqual([]);
  });

  it("does not match a prefix glued to a preceding word character", () => {
    expect(extractMcpToolRefs("opencode", "xinfraweaver_scan")).toEqual([]);
  });
});

describe("findDanglingPromptToolRefs", () => {
  it("reports only names the server did not register", () => {
    expect(
      findDanglingPromptToolRefs({
        agentId: "opencode",
        prompt: "use infraweaver_scan, infraweaver_ghost and infraweaver_scan again",
        toolNames: ["scan", "select_mode"],
      }),
    ).toEqual(["ghost"]);
  });

  it("is empty when every advertised tool is registered", () => {
    expect(
      findDanglingPromptToolRefs({
        agentId: "claude",
        prompt: "mcp__infraweaver__scan and mcp__infraweaver__select_mode",
        toolNames: ["scan", "select_mode"],
      }),
    ).toEqual([]);
  });

  // it REPORTS rather than throwing precisely so customer-authored prompt text
  // (a repo instruction file, an issue body) cannot fail a run.
  it("returns rather than throws on customer-authored drift", () => {
    expect(() =>
      findDanglingPromptToolRefs({
        agentId: "opencode",
        prompt: "my README says infraweaver_totally_made_up",
        toolNames: [],
      }),
    ).not.toThrow();
  });
});
