import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { parseBetterleaksReport, scanAddedSecrets } from "#app/mcp/terraform/secretScan";
import { run, runAsync } from "#app/mcp/terraform/subprocess";

vi.mock("#app/mcp/terraform/subprocess", () => ({ run: vi.fn(), runAsync: vi.fn() }));

const report = (findings: unknown[]) =>
  JSON.stringify({
    schema_version: "1",
    findings,
    scan: { state: "complete", betterleaks_version: "v2.0.0-rc.1", num_findings: findings.length },
  });

describe("parseBetterleaksReport", () => {
  it("makes each v2 finding a critical concern, relative to the scan directory", () => {
    const {
      concerns: [c],
    } = parseBetterleaksReport(
      report([
        {
          rule_id: "aws-access-token",
          description: "AWS access key",
          confidence: "high",
          location: { path: "infra/envs/prod/terraform.tfvars", start_line: 3 },
          match: { value: "REDACTED" },
          attributes: { "git.sha": "84ba3de1234567890" },
        },
      ]),
      "infra/",
    );
    expect(c).toMatchObject({
      rule_id: "betterleaks:aws-access-token",
      severity: "critical",
      location: { file: "envs/prod/terraform.tfvars", line: 3 },
      evidence: "AWS access key: a secret is added in commit 84ba3de (value redacted)",
    });
  });

  it("reports a low-confidence match without gating on it, and skips files outside the scan", () => {
    const { concerns } = parseBetterleaksReport(
      report([
        {
          rule_id: "generic-api-key",
          confidence: "low",
          location: { path: "infra/x.tf", start_line: 1 },
        },
        { rule_id: "generic-api-key", location: { path: "app/server.go", start_line: 9 } },
      ]),
      "infra/",
    );
    expect(concerns.map((c) => [c.location.file, c.severity])).toEqual([["x.tf", "medium"]]);
  });

  /** betterleaks' generic-password rule matched a Secrets Manager ARN on a live review. */
  it("drops a match whose line, as its commit added it, only names a secret store", () => {
    const lines: Record<string, string> = {
      "abc1234:infra/web.tf:4": `  DB_PASSWORD = "arn:aws:secretsmanager:eu-west-2:111122223333:secret:web/db-AbCdEf"`,
      "abc1234:infra/run.tf:7": `            secret  = "projects/demo/secrets/db-password/versions/latest"`,
      "abc1234:infra/vars.tf:2": `  db_password = "Pr0d-Db-9fK2!xQz" # arn:aws:secretsmanager:eu-west-2:1:secret:x`,
      "abc1234:infra/two.tf:3": `  a = { k = "arn:aws:kms:eu-west-2:1:key/x", p = "Pr0d-Db-9fK2!xQz" }`,
    };
    const at = (file: string, line: number) => ({
      rule_id: "generic-password",
      confidence: "low",
      location: { path: file, start_line: line },
      attributes: { "git.sha": "abc1234" },
    });
    const { concerns } = parseBetterleaksReport(
      report([
        at("infra/web.tf", 4),
        at("infra/run.tf", 7),
        at("infra/vars.tf", 2),
        at("infra/two.tf", 3),
        // no line to read: kept
        { ...at("infra/gone.tf", 1), attributes: {} },
      ]),
      "infra/",
      (sha, path, line) => lines[`${sha}:${path}:${line}`] ?? null,
    );
    expect(concerns.map((c) => c.location.file)).toEqual(["vars.tf", "two.tf", "gone.tf"]);
  });

  /** the report does not say where on the line a match is, so only a line that is nothing but the pointer is dropped */
  it("keeps a match on a line that holds anything besides the pointer, in any file type", () => {
    const lines: Record<string, string> = {
      "s:deploy.sh:1": `export SECRET_ARN="arn:aws:secretsmanager:eu-west-2:1:secret:x" DB_PASSWORD=Pr0d-Db-9fK2xQz`,
      "s:c.py:1": `conn = connect("arn:aws:secretsmanager:eu-west-2:1:secret:x", 'Pr0d-Db-9fK2!xQz')`,
      "s:a.tf:1": `db_password = "/prod/db/password" # was "Pr0d-Db-9fK2!xQz"`,
      "s:k.tf:1": `aws_secret_access_key = "/wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKE"`,
      "s:app.json:1": `  "DB_PASSWORD": "arn:aws:secretsmanager:eu-west-2:1:secret:x",`,
      "s:app.yml:1": `db_password: 'projects/demo/secrets/db/versions/latest'`,
    };
    const at = (file: string) => ({
      rule_id: "generic-password",
      location: { path: file, start_line: 1 },
      attributes: { "git.sha": "s" },
    });
    const { concerns } = parseBetterleaksReport(
      report(["deploy.sh", "c.py", "a.tf", "k.tf", "app.json", "app.yml"].map(at)),
      "",
      (sha, path, line) => lines[`${sha}:${path}:${line}`] ?? null,
    );
    expect(concerns.map((c) => c.location.file)).toEqual(["deploy.sh", "c.py", "a.tf", "k.tf"]);
  });

  it("says whether the scan completed", () => {
    expect(parseBetterleaksReport(report([])).complete).toBe(true);
    const incomplete = JSON.stringify({
      schema_version: "1",
      findings: [],
      scan: { state: "incomplete" },
    });
    expect(parseBetterleaksReport(incomplete).complete).toBe(false);
  });

  it("refuses a v1 report rather than misreading it", () => {
    expect(() => parseBetterleaksReport(JSON.stringify([{ RuleID: "x", File: "a.tf" }]))).toThrow(
      /betterleaks v2 is required/,
    );
  });
});

describe("scanAddedSecrets", () => {
  it("reads each blob once, however many matches it holds", async () => {
    const ok = (stdout: string) => ({ status: 0, stdout, stderr: "", missing: false });
    vi.mocked(runAsync).mockImplementation(async (_cmd, args) => {
      const at = (file: string, line: number) => ({
        rule_id: "generic-password",
        location: { path: file, start_line: line },
        attributes: { "git.sha": "abc1234" },
      });
      const findings = [at("a.tf", 1), at("a.tf", 2), at("a.tf", 3), at("b.tf", 1)];
      writeFileSync(args[args.indexOf("-o") + 1] as string, report(findings));
      return ok("");
    });
    vi.mocked(run).mockImplementation((_cmd, args) => {
      if (args[0] === "rev-parse") return ok(args[1] === "--show-toplevel" ? "/repo\n" : "\n");
      return ok('password = "Pr0d-Db-9fK2!xQz"\ntoken = "Pr0d-T0ken"\nkey = "Pr0d-K3y"\n');
    });
    const scan = await scanAddedSecrets("/repo", "base", tmpdir());
    expect(scan.concerns).toHaveLength(4);
    const shows = vi.mocked(run).mock.calls.filter(([, args]) => args[0] === "show");
    expect(shows.map(([, args]) => args[1])).toEqual(["abc1234:a.tf", "abc1234:b.tf"]);
  });
});
