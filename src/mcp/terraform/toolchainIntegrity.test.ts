import { describe, expect, it } from "vitest";
import {
  COMPROMISED_RELEASES,
  compromisedRelease,
  compromisedToolMessage,
  parseToolVersion,
} from "#app/mcp/terraform/toolchainIntegrity";

describe("parseToolVersion", () => {
  it("reads the version out of each tool's own format", () => {
    expect(parseToolVersion("Version: 0.69.4\nVulnerability DB:\n  Version: 2")).toBe("0.69.4");
    expect(parseToolVersion("TFLint version 0.52.0")).toBe("0.52.0");
    expect(parseToolVersion("3.2.451")).toBe("3.2.451");
    expect(parseToolVersion("Conftest: v0.56.0\nOPA: v0.68.0")).toBe("0.56.0");
  });

  it("returns null rather than guessing when there is no version", () => {
    expect(parseToolVersion("")).toBeNull();
    expect(parseToolVersion("command not found")).toBeNull();
  });
});

describe("compromisedRelease", () => {
  it("flags every malicious Trivy build from the March 2026 incident", () => {
    for (const v of ["0.69.4", "0.69.5", "0.69.6"]) {
      const rel = compromisedRelease("trivy", v);
      expect(rel, `trivy ${v} must be denied`).not.toBeNull();
      expect(rel?.advisory).toBe("GHSA-69fq-xp46-6x23");
    }
  });

  it("does NOT flag the last clean release or anything after the fix", () => {
    // The failure mode a version RANGE would cause: sweeping up the fixed
    // release turns a security control into an outage.
    for (const v of ["0.69.3", "0.69.7", "0.70.0", "0.55.0", "1.0.0"]) {
      expect(compromisedRelease("trivy", v), `trivy ${v} must be allowed`).toBeNull();
    }
  });

  it("is scoped to the affected tool — a shared version number is not an advisory", () => {
    expect(compromisedRelease("checkov", "0.69.4")).toBeNull();
    expect(compromisedRelease("tflint", "0.69.4")).toBeNull();
  });

  it("is a no-op when the version could not be detected", () => {
    expect(compromisedRelease("trivy", null)).toBeNull();
  });

  it("pins exact versions only — never a range", () => {
    for (const rel of COMPROMISED_RELEASES) {
      for (const v of rel.versions) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });
});

describe("compromisedToolMessage", () => {
  it("names the advisory, the safe version, and says the scan did not run", () => {
    const rel = COMPROMISED_RELEASES[0];
    expect(rel).toBeDefined();
    if (!rel) return;
    const msg = compromisedToolMessage(rel, "0.69.4");
    expect(msg).toContain("GHSA-69fq-xp46-6x23");
    expect(msg).toContain("0.69.3");
    expect(msg).toContain("no findings were produced");
    // the tag-repointing lesson must be in the operator's face, since re-pulling
    // from a pinned action tag was itself a compromised path.
    expect(msg).toContain("trivy-action");
  });
});
