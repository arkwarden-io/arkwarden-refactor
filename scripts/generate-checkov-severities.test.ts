/**
 * The checkov severity generator's pure half: how a check's rating is chosen.
 * The table it writes decides whether a checkov-only finding can fail a pull
 * request's gate, so a rule that fires on the wrong title is a gate that
 * blocks — or passes — for the wrong reason.
 */
import { describe, expect, it } from "vitest";
import {
  parsePolicyIndex,
  rateChecks,
  renderModule,
  trivySeverities,
} from "../scripts/generate-checkov-severities.ts";

const rate = (id: string, title: string, trivy: Record<string, "critical" | "high"> = {}) =>
  rateChecks(new Map([[id, title]]), new Map(Object.entries(trivy)))[0];

describe("rateChecks", () => {
  it("takes a reviewer's rating over everything else", () => {
    expect(
      rate("CKV_AWS_40", "Ensure IAM policies are attached only to groups or roles"),
    ).toMatchObject({
      severity: "low",
      basis: expect.stringMatching(/^reviewed: /),
    });
  });

  it("rates a check the taxonomy maps as trivy rates the same misconfiguration", () => {
    expect(
      rate("CKV_AWS_24", "Ensure no security groups allow ingress from 0.0.0.0:0 to port 22", {
        "aws-0107": "critical",
      }),
    ).toMatchObject({ severity: "critical", basis: "trivy AWS-0107" });
  });

  it("applies the title rules in order, so the narrow exception wins", () => {
    const cases: [string, string, string][] = [
      ["Ensure HTTP HTTPS Target group defines Healthcheck", "low", "not-security"],
      ["Ensure no security groups allow egress from 0.0.0.0:0 to port -1", "medium", "egress"],
      [
        "Ensure no security groups allow ingress from 0.0.0.0:0 to port 3389",
        "high",
        "internet-exposure",
      ],
      ["Ensure IAM password policy requires at least one symbol", "medium", "password-policy"],
      [
        "Ensure no hard coded AWS access key and secret key exists in provider",
        "critical",
        "secret-in-config",
      ],
      ["Ensure OSS bucket is encrypted with Customer Master Key", "low", "customer-managed-key"],
      ["Ensure disk is encrypted", "high", "encryption-at-rest"],
      ["Do not admit privileged containers", "high", "over-broad-access"],
      ["Ensure that Lambda function URLs AuthType is not None", "high", "authentication"],
      ["Ensure the OSS bucket has access logging enabled", "medium", "audit-logging"],
      ["Ensure Redshift cluster has tags", "low", "hygiene"],
      ["Ensure the widget is frobnicated", "medium", "default"],
    ];
    for (const [title, severity, basis] of cases) {
      expect(rate("CKV_X_1", title), title).toMatchObject({ severity, basis });
    }
  });

  it("ignores a URL in a title", () => {
    expect(
      rate(
        "CKV_X_1",
        "Ensure that RDS PostgreSQL instances use a non vulnerable version (https://aws.amazon.com/security)",
      ),
    ).toMatchObject({ basis: "known-weakness" });
  });
});

describe("parsing the inputs", () => {
  it("reads each Terraform check once from the policy index", () => {
    const index = [
      "|  0 | CKV_AWS_1 | resource | aws_iam_policy | Ensure no admin | Terraform | [x](y) |",
      "|  1 | CKV_AWS_1 | resource | aws_iam_role | Ensure no admin | Terraform | [x](y) |",
      "|  2 | CKV_K8S_1 | resource | Pod | Do not share the host | Kubernetes | [x](y) |",
    ].join("\n");
    expect([...parsePolicyIndex(index)]).toEqual([["CKV_AWS_1", "Ensure no admin"]]);
  });

  it("reads a trivy check's id and severity from its METADATA", () => {
    const rego =
      "# METADATA\n# custom:\n#   id: AWS-0107\n#   avd_id: AVD-AWS-0107\n#   severity: CRITICAL\n";
    expect([...trivySeverities([rego])]).toEqual([["aws-0107", "critical"]]);
  });

  it("renders one line per check with its basis", () => {
    const module = renderModule([
      { id: "CKV_AWS_24", title: "Ensure no  SSH", severity: "high", basis: "trivy AWS-0107" },
    ]);
    expect(module).toContain('  CKV_AWS_24: "high", // trivy AWS-0107 — Ensure no SSH\n');
  });
});
