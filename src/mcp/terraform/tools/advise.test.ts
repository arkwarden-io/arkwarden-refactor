import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BASELINE_FILE, LEARNINGS_FILE } from "#app/brand";
import { buildLocalContext } from "#app/mcp/buildLocalContext";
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
    // Not a PR run unless a test says so: CI's own pull_request run sets
    // GITHUB_BASE_REF, which would send the baseline read to the base ref.
    vi.stubEnv("GITHUB_BASE_REF", "");
    dir = mkdtempSync(join(tmpdir(), "advise-"));
    mkdirSync(join(dir, "net"));
    writeFileSync(
      join(dir, "net/sg.tf"),
      [
        "# arkwarden:ignore:checkov:CKV_AWS_24: bastion is IP-allowlisted upstream",
        'resource "aws_security_group" "bastion" {}',
      ].join("\n"),
    );
    writeFileSync(join(dir, "main.tf"), 'resource "aws_s3_bucket" "logs" {}\n');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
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

  // On a PR run the checkout is the change under review: a waiver or a baseline
  // entry it adds has not been through review, so it must not be handed to the
  // agent as "a reviewed human decision — keep the code".
  describe("on a pull-request run", () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });

    beforeEach(() => {
      writeFileSync(join(dir, "net/sg.tf"), 'resource "aws_security_group" "bastion" {}\n');
      git("init", "-q", "-b", "main");
      git("config", "user.email", "t@example.invalid");
      git("config", "user.name", "t");
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      git("checkout", "-q", "-b", "pr");
      vi.stubEnv("GITHUB_BASE_REF", "main");
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("labels an inline ignore the change adds as unreviewed, not human_reviewed", () => {
      writeFileSync(
        join(dir, "net/sg.tf"),
        [
          "# arkwarden:ignore:checkov:CKV_AWS_24: trust me",
          'resource "aws_security_group" "bastion" {}',
        ].join("\n"),
      );

      const out = payloadOf(runAdvise(buildLocalContext({ cwd: dir }), { paths: ["net/"] }));
      const [sg] = out.files;
      expect(sg.human_reviewed).toBeUndefined();
      expect(sg.unreviewed.waivers[0]).toMatchObject({ rule: "checkov:CKV_AWS_24" });
      expect(out.guidance).toMatch(/`unreviewed`.*not a reason to keep the code/);
    });

    it("keeps an inline ignore the base already carries as human_reviewed", () => {
      writeFileSync(
        join(dir, "net/sg.tf"),
        [
          "# arkwarden:ignore:checkov:CKV_AWS_24: bastion is IP-allowlisted upstream",
          'resource "aws_security_group" "bastion" {}',
        ].join("\n"),
      );
      git("checkout", "-q", "main");
      git("commit", "-qam", "waiver");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      git("checkout", "-q", "pr");
      git("merge", "-q", "--ff-only", "main");
      // the line moves on the PR, which is not a new decision
      writeFileSync(join(dir, "net/sg.tf"), `\n${readFileSync(join(dir, "net/sg.tf"), "utf-8")}`);

      const out = payloadOf(runAdvise(buildLocalContext({ cwd: dir }), { paths: ["net/"] }));
      const [sg] = out.files;
      expect(sg.human_reviewed.waivers[0]).toMatchObject({ rule: "checkov:CKV_AWS_24" });
      expect(sg.unreviewed).toBeUndefined();
    });

    it("labels baseline entries the change adds as unreviewed", () => {
      writeFileSync(
        join(dir, BASELINE_FILE),
        JSON.stringify(
          nextBaseline([concern("checkov:CKV_AWS_18", "main.tf")], null, "2026-09-01"),
        ),
      );

      const out = payloadOf(runAdvise(buildLocalContext({ cwd: dir }), { paths: ["main.tf"] }));
      const [main] = out.files;
      expect(main.human_reviewed).toBeUndefined();
      expect(main.unreviewed.accepted_findings).toEqual(["checkov:CKV_AWS_18"]);
    });

    it("reads the suppression policy from the base ref, not the change", () => {
      writeFileSync(
        join(dir, ".arkwarden.yml"),
        [
          "suppressions:",
          "  - rule: checkov:CKV_AWS_18",
          "    reason: self-approved",
          "    paths: [main.tf]",
        ].join("\n"),
      );

      const out = payloadOf(runAdvise(buildLocalContext({ cwd: dir }), { paths: ["main.tf"] }));
      expect(out.files[0].human_reviewed).toBeUndefined();

      // off a pull request the checkout is what applies, so the same entry shows
      vi.stubEnv("GITHUB_BASE_REF", "");
      const local = payloadOf(runAdvise(buildLocalContext({ cwd: dir }), { paths: ["main.tf"] }));
      expect(local.files[0].human_reviewed.waivers[0]).toMatchObject({
        rule: "checkov:CKV_AWS_18",
      });
    });
  });

  it("reports paths that match no Terraform file instead of reading them", () => {
    const ctx = buildLocalContext({ cwd: dir });
    const out = payloadOf(runAdvise(ctx, { paths: ["../../etc/passwd", "nope.tf"] }));
    expect(out.files).toEqual([]);
    expect(out.not_found).toEqual(["../../etc/passwd", "nope.tf"]);
  });
});
