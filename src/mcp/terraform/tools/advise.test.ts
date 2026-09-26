import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BASELINE_FILE, LEARNINGS_FILE } from "#app/brand";
import { buildLocalContext } from "#app/mcp/localServer";
import { nextBaseline } from "#app/mcp/terraform/baseline";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { runAdvise } from "#app/mcp/terraform/tools/advise";
import type { Concern } from "#app/mcp/terraform/types";

function concern(rule: string, file: string): Concern {
  return {
    id: `${rule}-${file}`,
    source: "checkov",
    rule_id: rule,
    severity: "high",
    category: "security",
    evidence: rule,
    location: { file, line: 1 },
    remediation_hint: null,
  };
}

// a JSON round trip, so the assertions see exactly what the agent is sent.
function payloadOf(result: unknown): Record<string, any> {
  return JSON.parse(JSON.stringify(result));
}

describe("terraform_advise", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "advise-"));
    mkdirSync(join(dir, "net"));
    writeFileSync(
      join(dir, "net/sg.tf"),
      [
        "# infraweaver:ignore:checkov:CKV_AWS_24: bastion is IP-allowlisted upstream",
        'resource "aws_security_group" "bastion" {}',
      ].join("\n"),
    );
    writeFileSync(join(dir, "main.tf"), 'resource "aws_s3_bucket" "logs" {}\n');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("gathers waivers, the resolved ledger and accepted findings per file, by trust tier", () => {
    const first = nextBaseline(
      [concern("checkov:CKV_AWS_20", "main.tf"), concern("checkov:CKV_AWS_18", "main.tf")],
      null,
      "2026-08-01",
    );
    const second = nextBaseline([concern("checkov:CKV_AWS_18", "main.tf")], first, "2026-09-01");
    writeFileSync(join(dir, BASELINE_FILE), JSON.stringify(second));

    const ctx = buildLocalContext({ cwd: dir });
    const out = payloadOf(runAdvise(ctx, { paths: ["main.tf", "net/"] }));

    const main = out.files.find((f: { file: string }) => f.file === "main.tf");
    expect(main.human_reviewed.accepted_findings).toEqual(["checkov:CKV_AWS_18"]);
    expect(main.machine_confirmed.resolved_here).toEqual([
      { rule_id: "checkov:CKV_AWS_20", resolved_at: "2026-09-01" },
    ]);

    const sg = out.files.find((f: { file: string }) => f.file === "net/sg.tf");
    expect(sg.human_reviewed.waivers[0]).toMatchObject({ rule: "checkov:CKV_AWS_24" });
    expect(out.scan_note).toMatch(/run terraform_scan/);
    expect(out.untrusted_data).toBeTruthy();
  });

  it("adds this session's open findings and matching learnings when present", () => {
    const ctx = buildLocalContext({ cwd: dir });
    scanSessionOf(ctx.toolState).lastScanConcerns = [concern("checkov:CKV_AWS_18", "main.tf")];
    writeFileSync(
      join(ctx.tmpdir, LEARNINGS_FILE),
      "- main.tf buckets must stay private\n- domain.tf is not this file\n- other\n",
    );

    const out = payloadOf(runAdvise(ctx, { paths: ["main.tf"] }));
    const [main] = out.files;
    expect(main.scanner.open_findings).toEqual([
      { rule_id: "checkov:CKV_AWS_18", severity: "high", line: 1 },
    ]);
    expect(main.heuristic.learnings).toEqual(["- main.tf buckets must stay private"]);
    expect(out.baseline_note).toMatch(/--write-baseline/);
  });

  it("reports paths that match no Terraform file instead of reading them", () => {
    const ctx = buildLocalContext({ cwd: dir });
    const out = payloadOf(runAdvise(ctx, { paths: ["../../etc/passwd", "nope.tf"] }));
    expect(out.files).toEqual([]);
    expect(out.not_found).toEqual(["../../etc/passwd", "nope.tf"]);
  });
});
