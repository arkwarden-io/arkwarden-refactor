import { describe, expect, it } from "vitest";
import { CHECKOV_SEVERITIES } from "#app/mcp/terraform/checkovSeverities";
import { crosswalkFor, PROWLER_CROSSWALKS } from "#app/mcp/terraform/prowlerCrosswalk";
import { CANONICAL_CLASSES } from "#app/mcp/terraform/taxonomy";
import { canonicalTrivyRule } from "#app/mcp/terraform/types";
import trivyLedger from "./__fixtures__/trivyChecksCrosswalk.json" with { type: "json" };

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

/**
 * The Azure and Google Cloud crosswalks. Their Trivy ids are not all in the engine's
 * taxonomy, so each one is pinned against `__fixtures__/trivyChecksCrosswalk.json`: the
 * id as an alias in the check's own metadata at the pinned trivy-checks commit, with the
 * check's title and path so a reviewer can read what the rule is.
 */
const CLOUDS = [
  { provider: "azure", checkov: /^CKV2?_AZURE_\d+$/, trivy: /^AVD-AZU-\d{4}$/, source: /^azure$/ },
  { provider: "gcp", checkov: /^CKV2?_GCP_\d+$/, trivy: /^AVD-GCP-\d{4}$/, source: /^gcp$/ },
] as const;

const CLOUD_ONLY = {
  azure: ["entra_privileged_user_has_mfa", "entra_non_privileged_user_has_mfa"],
  gcp: ["iam_sa_user_managed_key_rotate_90_days", "apikeys_key_rotated_in_90_days"],
};

/** checks a static rule cannot show passed: the proof is the plan alone (see the last describe) */
const NO_RULE = {
  azure: [
    "storage_ensure_minimum_tls_version_12",
    "sqlserver_auditing_enabled",
    "app_client_certificates_on",
  ],
  gcp: [
    "cloudstorage_bucket_logging_enabled",
    "compute_firewall_rdp_access_from_the_internet_allowed",
    "compute_instance_default_service_account_in_use",
    "compute_instance_default_service_account_in_use_with_full_api_access",
    "compute_subnet_flow_logs_enabled",
    "cloudsql_instance_automated_backups",
    "cloudsql_instance_mysql_local_infile_flag",
    "kms_key_rotation_max_90_days",
    "cloudfunction_function_not_publicly_accessible",
  ],
};

describe.each(CLOUDS)("the $provider Prowler crosswalk", ({ provider, checkov, trivy }) => {
  const file = PROWLER_CROSSWALKS.find((c) => c.provider === provider);
  const list = file?.checks ?? [];
  const ledger: Record<string, { title: string; check: string }> = trivyLedger.checks;

  it("covers 30 distinct checks and says where they came from and when", () => {
    expect(list).toHaveLength(30);
    expect(new Set(list.map((c) => c.check)).size).toBe(30);
    expect(file?.source).toMatchObject({
      project: "prowler-cloud/prowler",
      release: "5.52.0",
      retrieved: "2026-11-27",
    });
    expect(file?.source.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(file?.selection).toMatch(/not a measured ranking/);
    expect(file?.rule_sources.trivy).toContain(trivyLedger.commit.slice(0, 12));
  });

  it("names only Checkov rules in the pinned policy index, for this cloud", () => {
    for (const c of list) {
      for (const rule of (c.rules ?? []).filter((r) => r.startsWith("checkov:"))) {
        const id = rule.slice("checkov:".length);
        expect(id, rule).toMatch(checkov);
        expect(Object.keys(CHECKOV_SEVERITIES), rule).toContain(id);
      }
    }
  });

  it("names only Trivy checks the pinned trivy-checks commit carries, for this cloud", () => {
    for (const c of list) {
      for (const rule of (c.rules ?? []).filter((r) => r.startsWith("trivy:"))) {
        const id = rule.slice("trivy:".length);
        expect(id, rule).toMatch(trivy);
        expect(ledger[id]?.title, rule).toBeTruthy();
      }
    }
  });

  it("pins no Trivy check the crosswalk does not use", () => {
    const used = new Set(
      list.flatMap((c) =>
        (c.rules ?? []).filter((r) => r.startsWith("trivy:")).map((r) => r.slice(6)),
      ),
    );
    const mine = Object.keys(ledger).filter((id) => trivy.test(id));
    expect(mine.sort()).toEqual([...used].sort());
  });

  it("gives every check exactly what its status promises", () => {
    for (const c of list) {
      if (c.status === "static") {
        expect(c.rules?.length, c.check).toBeGreaterThan(0);
        expect(c.change?.length, c.check).toBeGreaterThan(0);
      } else if (c.status === "no_rule") {
        expect(c.rules, c.check).toBeUndefined();
        expect(c.change?.length, c.check).toBeGreaterThan(0);
        expect(c.note, c.check).toBeTruthy();
      } else {
        expect(c.rules, c.check).toBeUndefined();
        expect(c.change, c.check).toBeUndefined();
        expect(c.note, c.check).toBeTruthy();
      }
      // a rule is named once per check
      expect(new Set(c.rules).size, c.check).toBe((c.rules ?? []).length);
    }
    expect(list.filter((c) => c.status === "cloud_only").map((c) => c.check)).toEqual(
      CLOUD_ONLY[provider],
    );
    expect(list.filter((c) => c.status === "no_rule").map((c) => c.check)).toEqual(
      NO_RULE[provider],
    );
  });

  it("writes each check in Prowler's id shape and never claims another cloud's check", () => {
    for (const c of list) expect(c.check).toMatch(/^[a-z0-9]+(_[a-z0-9]+)+$/);
    const others = PROWLER_CROSSWALKS.filter((f) => f.provider !== provider);
    for (const c of list) {
      expect(
        others.some((o) => o.checks.some((x) => x.check === c.check)),
        c.check,
      ).toBe(false);
    }
  });

  it("looks a check up by its Prowler id, and only exactly", () => {
    const first = list[0];
    expect(crosswalkFor(first?.check ?? "")).toEqual(first);
    expect(crosswalkFor(` ${first?.check} `)).toEqual(first);
    expect(crosswalkFor(`${first?.check}_x`)).toBeNull();
  });
});

describe("the Azure and Google Cloud crosswalks read the same setting as the check", () => {
  const rules = (id: string) => crosswalkFor(id)?.rules ?? [];

  it("names a Trivy rule for a port only when that rule is about that port", () => {
    // trivy's SSH and RDP rules for Azure test the one port; Google's RDP rule only fires on
    // a rule with no tags, so tagging a rule would clear it with port 3389 still open
    expect(rules("network_ssh_internet_access_restricted")).toContain("trivy:AVD-AZU-0050");
    expect(rules("network_rdp_internet_access_restricted")).toContain("trivy:AVD-AZU-0048");
    expect(rules("compute_firewall_rdp_access_from_the_internet_allowed")).toEqual([]);
  });

  it("leaves out a broader Trivy rule: a correct fix would leave it firing", () => {
    // AVD-AZU-0029 fires on any public range, not only 0.0.0.0 to 255.255.255.255
    expect(rules("sqlserver_unrestricted_inbound_access")).toEqual(["checkov:CKV_AZURE_11"]);
    // AVD-GCP-0017 fires on a public IPv4 address and on a public authorized network, so
    // fixing one of the two checks leaves it firing on the other
    expect(rules("cloudsql_instance_public_access")).toEqual(["checkov:CKV_GCP_11"]);
    expect(rules("cloudsql_instance_public_ip")).toEqual(["checkov:CKV_GCP_60"]);
  });

  it("leaves out a check whose rules read another setting", () => {
    // Prowler's soft-delete check reads the container retention policy, which neither
    // Checkov's CKV2_AZURE_38 nor Trivy's AVD-AZU-0056 does (they read blob retention)
    expect(crosswalkFor("storage_ensure_soft_delete_is_enabled")).toBeNull();
  });
});

describe("a rule that can be quiet while Prowler still fails proves nothing", () => {
  // each of these rules reports nothing (Checkov's UNKNOWN, or Trivy's exemption), not a failure,
  // for a resource Prowler fails, so a fix is not shown by the rule going quiet
  it("keeps every check a static rule can go quiet on, with Prowler still failing, out of the proof", () => {
    for (const id of [...NO_RULE.gcp, ...NO_RULE.azure]) {
      const c = crosswalkFor(id);
      expect(c?.status, id).toBe("no_rule");
      expect(c?.rules, id).toBeUndefined();
      expect(c?.change?.length, id).toBeGreaterThan(0);
      expect(c?.note, id).toMatch(/proof is the plan alone/);
    }
  });

  it("names only Trivy for the storage account's default network action", () => {
    // Checkov's CKV_AZURE_35 reports nothing for an account with no network rules, which Azure
    // leaves open by default; Trivy's AVD-AZU-0012 fires on it
    const c = crosswalkFor("storage_default_network_access_rule_is_denied");
    expect(c?.status).toBe("static");
    expect(c?.rules).toEqual(["trivy:AVD-AZU-0012"]);
  });
});

describe("a scanner that can go quiet while Prowler still fails is not named for that check", () => {
  // Checkov reports nothing for a template-made instance whose setting is gone, and Trivy does
  // not read a template at all, so only Trivy is named for these Google Cloud instance checks
  it("names only Trivy for the Google Cloud instance checks Checkov skips on a template", () => {
    for (const [id, rules] of [
      ["compute_instance_public_ip", ["trivy:AVD-GCP-0031"]],
      ["compute_instance_serial_ports_in_use", ["trivy:AVD-GCP-0032"]],
      ["compute_instance_ip_forwarding_is_enabled", ["trivy:AVD-GCP-0043"]],
      ["compute_instance_block_project_wide_ssh_keys_disabled", ["trivy:AVD-GCP-0030"]],
      ["compute_instance_shielded_vm_enabled", ["trivy:AVD-GCP-0041", "trivy:AVD-GCP-0045"]],
      ["compute_firewall_ssh_access_from_the_internet_allowed", ["trivy:AVD-GCP-0071"]],
      ["dns_dnssec_disabled", ["trivy:AVD-GCP-0013"]],
      ["network_ssh_internet_access_restricted", ["trivy:AVD-AZU-0050"]],
      ["network_rdp_internet_access_restricted", ["trivy:AVD-AZU-0048"]],
      ["bigquery_dataset_public_access", ["checkov:CKV_GCP_15"]],
    ] as const) {
      const c = crosswalkFor(id);
      expect(c?.status, id).toBe("static");
      expect(c?.rules, id).toEqual(rules);
      expect(c?.note, id).toMatch(/only/);
    }
  });
});
