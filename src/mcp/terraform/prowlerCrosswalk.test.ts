import { describe, expect, it } from "vitest";
import { CHECKOV_SEVERITIES } from "#app/mcp/terraform/checkovSeverities";
import { crosswalkFor, PROWLER_CROSSWALKS } from "#app/mcp/terraform/prowlerCrosswalk";
import { CANONICAL_CLASSES } from "#app/mcp/terraform/taxonomy";
import { canonicalTrivyRule } from "#app/mcp/terraform/types";

const aws = PROWLER_CROSSWALKS.find((c) => c.provider === "aws");
const checks = aws?.checks ?? [];

describe("the AWS Prowler crosswalk", () => {
  it("covers 30 distinct checks and says where they came from and when", () => {
    expect(checks).toHaveLength(30);
    expect(new Set(checks.map((c) => c.check)).size).toBe(30);
    expect(aws?.source).toMatchObject({
      project: "prowler-cloud/prowler",
      release: "5.52.0",
      retrieved: "2026-11-26",
    });
    expect(aws?.source.commit).toMatch(/^[0-9a-f]{40}$/);
    // honest about how the 30 were chosen: there is no failure data to rank by
    expect(aws?.selection).toMatch(/not a measured ranking/);
  });

  it("names only Checkov and Trivy rules the engine's own tables carry", () => {
    const trivy = new Set(CANONICAL_CLASSES.flatMap((c) => c.rules.map(canonicalTrivyRule)));
    for (const c of checks) {
      for (const rule of c.rules ?? []) {
        const [source, id] = rule.split(":");
        if (source === "checkov") {
          expect(Object.keys(CHECKOV_SEVERITIES), rule).toContain(id);
        } else if (source === "trivy") {
          expect([...trivy], rule).toContain(canonicalTrivyRule(id ?? ""));
        } else {
          throw new Error(`${c.check}: unknown rule source in ${rule}`);
        }
      }
    }
  });

  it("gives every check exactly what its status promises", () => {
    for (const c of checks) {
      if (c.status === "static") {
        expect(c.rules?.length, c.check).toBeGreaterThan(0);
        expect(c.change?.length, c.check).toBeGreaterThan(0);
      } else if (c.status === "no_rule") {
        expect(c.rules, c.check).toBeUndefined();
        expect(c.change?.length, c.check).toBeGreaterThan(0);
        expect(c.note, c.check).toBeTruthy();
      } else {
        // a check no Terraform fixes names no attribute and says why
        expect(c.rules, c.check).toBeUndefined();
        expect(c.change, c.check).toBeUndefined();
        expect(c.note, c.check).toBeTruthy();
      }
    }
    expect(checks.filter((c) => c.status === "cloud_only").map((c) => c.check)).toEqual([
      "iam_root_mfa_enabled",
      "iam_user_mfa_enabled_console_access",
      "iam_rotate_access_key_90_days",
    ]);
    expect(checks.filter((c) => c.status === "no_rule").map((c) => c.check)).toEqual([
      "s3_bucket_secure_transport_policy",
    ]);
  });

  it("only claims a rule that reads the same setting as the check", () => {
    // a port-specific check must not be proven by the scanner's any-port rule: a
    // correct fix to port 22 would still leave `AVD-AWS-0107` firing on port 443
    for (const id of [
      "ec2_securitygroup_allow_ingress_from_internet_to_tcp_port_22",
      "ec2_securitygroup_allow_ingress_from_internet_to_tcp_port_3389",
    ]) {
      expect(crosswalkFor(id)?.rules?.some((r) => r.startsWith("trivy:"))).toBe(false);
    }
  });

  it("looks a check up by its Prowler id, and only exactly", () => {
    expect(crosswalkFor("s3_bucket_default_encryption")?.rules).toContain("checkov:CKV_AWS_19");
    expect(crosswalkFor(" s3_bucket_default_encryption ")?.status).toBe("static");
    expect(crosswalkFor("s3_bucket_default")).toBeNull();
    expect(crosswalkFor("")).toBeNull();
  });

  it("writes each check in Prowler's id shape", () => {
    for (const c of checks) expect(c.check).toMatch(/^[a-z0-9]+(_[a-z0-9]+)+$/);
  });
});
