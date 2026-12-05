import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildLocalContext } from "#app/mcp/buildLocalContext";
import { buildConcern } from "#app/mcp/terraform/types";

const scanners = vi.hoisted(() => ({ concerns: [] as unknown[] }));

vi.mock("#app/mcp/terraform/scannerCache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/scannerCache")>();
  return {
    ...actual,
    runScannersCached: vi.fn(async () => [
      { source: "trivy", ran: true, concerns: scanners.concerns },
    ]),
  };
});

const { TerraformEmitEvidenceTool } = await import("#app/mcp/terraform/tools/emitEvidence");

type ExecutableTool = { execute: (args: object) => Promise<{ isError?: boolean }> };

function finding(rule: string, severity: "low" | "medium" | "high" | "critical") {
  return buildConcern({
    source: "trivy",
    rule,
    file: "main.tf",
    line: 1,
    severity,
    category: "security",
    evidence: `${rule} flagged`,
    remediation_hint: null,
  });
}

describe("evidence scope", () => {
  let cwd: string;

  beforeEach(() => {
    vi.stubEnv("ARKWARDEN_SIGNING_KEY", "");
    cwd = mkdtempSync(join(tmpdir(), "arkwarden-scope-"));
    writeFileSync(join(cwd, "main.tf"), 'resource "aws_s3_bucket" "b" {}\n');
    scanners.concerns = [finding("AVD-AWS-0001", "high"), finding("AVD-AWS-0002", "low")];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  });

  async function emit(options: Parameters<typeof buildLocalContext>[0], args: object = {}) {
    await (
      TerraformEmitEvidenceTool(buildLocalContext(options)) as unknown as ExecutableTool
    ).execute(args);
    return JSON.parse(readFileSync(join(cwd, "compliance", "arkwarden-evidence.json"), "utf8"));
  }

  it("states what the operator's threshold dropped, so a reduced view cannot read as clean", async () => {
    const bundle = await emit({ cwd, severityThreshold: "high" });
    expect(bundle.scope.severity_threshold).toBe("high");
    expect(bundle.scope.omitted_below_threshold).toBe(1);
    expect(bundle.summary.total).toBe(1);
  });

  it("does not let the model raise the threshold to hide findings", async () => {
    const bundle = await emit({ cwd }, { severity_threshold: "critical" });
    expect(bundle.scope.severity_threshold).toBe("low");
    expect(bundle.scope.omitted_below_threshold).toBe(0);
    expect(bundle.summary.total).toBe(2);
    expect(bundle.posture).not.toBe("clean");
  });
});
