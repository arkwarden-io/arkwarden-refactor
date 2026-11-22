import { describe, expect, it } from "vitest";
import {
  egressEnvFor,
  egressPolicyFor,
  parseToolsNetwork,
  SCANNER_EGRESS_ALLOWLIST,
} from "#app/mcp/terraform/scannerEgress";

describe("parseToolsNetwork", () => {
  it("defaults to the allow-list, and `open` is the explicit way out", () => {
    expect(parseToolsNetwork(undefined).base).toBe("deny");
    expect(parseToolsNetwork("").base).toBe("deny");
    expect(parseToolsNetwork("open").base).toBe("open");
    expect(egressPolicyFor("terraform", parseToolsNetwork(undefined))).toBe("deny");
  });

  it("reads `allowlist` as the policy `deny` was always called, in the base and per tool", () => {
    const d = parseToolsNetwork("allowlist,terraform=open,trivy=allowlist");
    expect(d.base).toBe("deny");
    expect(d.unknown).toEqual([]);
    expect(egressPolicyFor("terraform", d)).toBe("open");
    expect(egressPolicyFor("trivy", d)).toBe("deny");
  });

  it("parses a base policy with per-tool overrides", () => {
    const d = parseToolsNetwork("deny,checkov=open");
    expect(d.base).toBe("deny");
    expect(d.perTool.get("checkov")).toBe("open");
    expect(egressPolicyFor("trivy", d)).toBe("deny");
    expect(egressPolicyFor("checkov", d)).toBe("open");
  });

  it("collects extra allowed hosts (private mirrors) via allow=", () => {
    const d = parseToolsNetwork("deny,allow=mirror.internal.example");
    expect(d.extraAllowedHosts).toEqual(["mirror.internal.example"]);
  });

  it("collects unrecognised tokens without failing OR silently changing posture", () => {
    const d = parseToolsNetwork("deny,trivy=maybe,bogus");
    expect(d.base).toBe("deny");
    expect(d.unknown).toEqual(["trivy=maybe", "bogus"]);
  });

  it("accepts newline separation, matching tools_enabled", () => {
    const d = parseToolsNetwork("deny\ntflint=open");
    expect(d.perTool.get("tflint")).toBe("open");
  });
});

describe("egressEnvFor", () => {
  it("returns null for an open tool — today's behaviour is untouched", () => {
    expect(egressEnvFor("trivy", undefined)).toBeNull();
    expect(egressEnvFor("trivy", parseToolsNetwork("open"))).toBeNull();
    expect(egressEnvFor("checkov", parseToolsNetwork("deny,checkov=open"))).toBeNull();
  });

  it("points every proxy variable at the blackhole for a denied tool", () => {
    const env = egressEnvFor("checkov", parseToolsNetwork("deny"));
    expect(env?.HTTP_PROXY).toBe("http://127.0.0.1:9");
    expect(env?.HTTPS_PROXY).toBe("http://127.0.0.1:9");
    // both case spellings — Go reads either, Python requests prefers lowercase.
    expect(env?.http_proxy).toBe("http://127.0.0.1:9");
    expect(env?.https_proxy).toBe("http://127.0.0.1:9");
  });

  it("admits each tool's documented distribution endpoints via NO_PROXY, nothing more", () => {
    const env = egressEnvFor("trivy", parseToolsNetwork("deny"));
    for (const host of SCANNER_EGRESS_ALLOWLIST.trivy ?? []) {
      expect(env?.NO_PROXY).toContain(host);
    }
    // checkov needs nothing: loopback only.
    expect(egressEnvFor("checkov", parseToolsNetwork("deny"))?.NO_PROXY).toBe(
      "127.0.0.1,localhost",
    );
  });

  it("appends operator-supplied mirror hosts to the denied tool's allowlist", () => {
    const env = egressEnvFor("trivy", parseToolsNetwork("deny,allow=mirror.internal.example"));
    expect(env?.NO_PROXY).toContain("mirror.internal.example");
  });

  it("keeps the allowlist MINIMAL — a denied tool never inherits another tool's hosts", () => {
    const env = egressEnvFor("checkov", parseToolsNetwork("deny"));
    expect(env?.NO_PROXY).not.toContain("ghcr.io");
    expect(env?.NO_PROXY).not.toContain("github.com");
  });
});
