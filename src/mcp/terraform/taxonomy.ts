/**
 * Cross-scanner canonical taxonomy (2c, v1).
 *
 * Different scanners flag the SAME real misconfiguration under different rule IDs
 * — trivy `AVD-AWS-0088`, checkov `CKV_AWS_19` and tfsec
 * `aws-s3-enable-bucket-encryption` are all "S3 bucket not encrypted". Without a
 * mapping, that one issue surfaces as up-to-three findings. This module maps known
 * rule IDs onto a canonical resource+misconfig class so the same issue at the same
 * resource collapses into ONE finding tagged with every tool that caught it.
 *
 * Scope: a curated table of high-value AWS + Azure misconfigs (the long tail and
 * further providers expand the table over time). The merge is conservative — it
 * only collapses concerns that share a canonical class AND a file AND were
 * reported by DIFFERENT tools, and it stands down entirely when the bucket
 * provably spans more than one resource ([[spansMultipleResources]]), so two
 * distinct resources in one file are never silently merged.
 */
import { type Concern, SEVERITY_RANK } from "#app/mcp/terraform/types";

export interface CanonicalClass {
  /** stable id, e.g. "aws-s3-encryption". */
  id: string;
  /** short human title for the merged finding. */
  title: string;
  /** member rule IDs (bare, lowercased — no scanner namespace). */
  rules: string[];
}

/** The curated taxonomy. Each entry's `rules` are the equivalent rule IDs across
 *  scanners. Keep `rules` lowercased + namespace-free; lookup normalises both. */
export const CANONICAL_CLASSES: readonly CanonicalClass[] = [
  {
    id: "aws-s3-encryption",
    title: "S3 bucket not encrypted at rest",
    rules: ["avd-aws-0088", "ckv_aws_19", "ckv_aws_145", "aws-s3-enable-bucket-encryption"],
  },
  {
    id: "aws-s3-logging",
    title: "S3 bucket access logging disabled",
    rules: ["avd-aws-0089", "ckv_aws_18", "aws-s3-enable-bucket-logging"],
  },
  {
    id: "aws-s3-public-access",
    title: "S3 bucket public access not blocked",
    rules: [
      "avd-aws-0086",
      "avd-aws-0087",
      "avd-aws-0091",
      "avd-aws-0093",
      "avd-aws-0094",
      "ckv_aws_53",
      "ckv_aws_54",
      "ckv_aws_55",
      "ckv_aws_56",
      "ckv2_aws_6",
      "aws-s3-block-public-acls",
      "aws-s3-block-public-policy",
      "aws-s3-ignore-public-acls",
      "aws-s3-no-public-buckets",
    ],
  },
  {
    id: "aws-sg-unrestricted-ingress",
    title: "Security group allows unrestricted ingress (0.0.0.0/0)",
    rules: [
      "avd-aws-0107",
      "ckv_aws_24",
      "ckv_aws_260",
      "aws-ec2-no-public-ingress-sgr",
      "aws-vpc-no-public-ingress-sgr",
    ],
  },
  {
    id: "aws-ec2-imdsv2",
    title: "EC2 instance allows IMDSv1 (token not required)",
    rules: ["avd-aws-0028", "ckv_aws_79", "aws-ec2-enforce-http-token-imds"],
  },
  {
    id: "aws-rds-encryption",
    title: "RDS storage not encrypted at rest",
    rules: ["avd-aws-0080", "ckv_aws_16", "aws-rds-encrypt-instance-storage-data"],
  },
  {
    id: "aws-ebs-encryption",
    title: "EBS volume not encrypted at rest",
    rules: ["avd-aws-0026", "avd-aws-0131", "ckv_aws_3", "aws-ec2-enable-volume-encryption"],
  },

  // ── Azure ────────────────────────────────────────────────────────────────
  // Every member id below was transcribed from the scanners' own sources
  // (aquasecurity/trivy-checks rego metadata — `custom.id` + `aliases` carry the
  // AVD id and the legacy tfsec name; bridgecrewio/checkov check sources), never
  // inferred from naming patterns. Deliberately EXCLUDED, with reasons, so they
  // are not "added for completeness" later:
  //   - ckv_azure_59 — its meaning CHANGED across checkov versions (blob public
  //     access before ~2.1.244, public_network_access after), so an ingested
  //     finding under that id is ambiguous by scan date.
  //   - ckv2_azure_34 — fires on exactly the 0.0.0.0–0.0.0.0 "allow Azure
  //     services" firewall rule that trivy avd-azu-0029 deliberately EXEMPTS;
  //     opposite semantics cannot share a class.
  //   - ckv_azure_93 / ckv2_azure_14 — customer-managed-key / graph-connectivity
  //     checks, much stricter than the plain disk-encryption class.
  //   - ckv_azure_160 (http) / ckv_azure_77 (udp) — different ports/protocols
  //     than the ssh/rdp classes; a port-80 rule is not a port-22 finding.
  //   - ckv2_azure_25 (SQL TDE) and ckv_azure_190/ckv2_azure_47 (account-level
  //     blob public access) — single-scanner: nothing to cross-merge with.
  {
    id: "azure-storage-container-public-access",
    title: "Storage container allows public (blob) access",
    rules: ["avd-azu-0007", "ckv_azure_34", "azure-storage-no-public-access"],
  },
  {
    id: "azure-nsg-ssh-from-internet",
    title: "NSG rule allows SSH (22) from the internet",
    rules: ["avd-azu-0050", "ckv_azure_10", "azure-network-ssh-blocked-from-internet"],
  },
  {
    id: "azure-nsg-rdp-from-internet",
    title: "NSG rule allows RDP (3389) from the internet",
    rules: ["avd-azu-0048", "ckv_azure_9", "azure-network-disable-rdp-from-internet"],
  },
  {
    // trivy's any-port/any-protocol ingress check has NO checkov equivalent
    // (checkov is per-port); this class merges only trivy with tfsec-named
    // ingested findings of the same check. On a 0.0.0.0/0 all-ports rule trivy
    // also fires the ssh/rdp checks above — those land in their own classes;
    // this one never absorbs them.
    id: "azure-nsg-unrestricted-ingress",
    title: "NSG rule allows unrestricted ingress from any IP",
    rules: ["avd-azu-0047", "azure-network-no-public-ingress"],
  },
  {
    // Both scanners only fire on an explicit `encryption_settings { enabled =
    // false }` — Azure applies platform-managed SSE unconditionally — so this
    // class is rare on modern configs, but when it fires it fires in pairs.
    id: "azure-disk-encryption",
    title: "Managed disk encryption explicitly disabled",
    rules: ["avd-azu-0038", "ckv_azure_2", "azure-compute-enable-disk-encryption"],
  },
  {
    id: "azure-storage-https",
    title: "Storage account does not enforce HTTPS-only transfer",
    rules: ["avd-azu-0008", "ckv_azure_3", "azure-storage-enforce-https"],
  },
  {
    id: "azure-storage-min-tls",
    title: "Storage account minimum TLS version below 1.2",
    rules: ["avd-azu-0011", "ckv_azure_44", "azure-storage-use-secure-tls-policy"],
  },
  {
    // trivy's check also fires on postgres/mysql/mariadb servers while
    // ckv_azure_113 is mssql-only. A file holding an mssql AND a postgres server
    // makes trivy fire twice — which the spansMultipleResources guard reads as
    // multi-resource and declines to merge, so the engine-scope mismatch cannot
    // pair a postgres finding with an mssql one.
    id: "azure-sql-public-network-access",
    title: "Database server allows public network access",
    rules: ["avd-azu-0022", "ckv_azure_113", "azure-database-no-public-access"],
  },
  {
    // ckv_azure_11 is a strict subset of avd-azu-0029 (full-range 0.0.0.0 →
    // 255.255.255.255 only); the full-range case is the one both flag.
    id: "azure-sql-firewall-open",
    title: "Database firewall rule open to the internet",
    rules: ["avd-azu-0029", "ckv_azure_11", "azure-database-no-public-firewall-access"],
  },
];

/** rule id (bare, lowercased) → canonical class id, built once from the table. */
const RULE_TO_CLASS: ReadonlyMap<string, string> = (() => {
  const m = new Map<string, string>();
  for (const c of CANONICAL_CLASSES) for (const r of c.rules) m.set(r, c.id);
  return m;
})();

const CLASS_BY_ID: ReadonlyMap<string, CanonicalClass> = new Map(
  CANONICAL_CLASSES.map((c) => [c.id, c]),
);

/** Strip a scanner namespace ("trivy:AVD-AWS-0088" → "avd-aws-0088") and lowercase. */
function bareRule(ruleId: string): string {
  const idx = ruleId.indexOf(":");
  const bare = idx === -1 ? ruleId : ruleId.slice(idx + 1);
  return bare.trim().toLowerCase();
}

/** The canonical class id this concern maps to, or null when it isn't in the table. */
export function canonicalClassOf(concern: Concern): string | null {
  return RULE_TO_CLASS.get(bareRule(concern.rule_id)) ?? null;
}

/**
 * True when a class+file bucket provably spans MORE THAN ONE resource. A concern
 * carries no resource address (the wire contract has file+line only), but one
 * specific rule fires at most once per resource — so the same (source, bare rule)
 * appearing twice in a bucket means two distinct resources are flagged. Note the
 * unit is the RULE, not the tool: a multi-rule class (e.g. the four S3
 * public-access checks) legitimately yields several same-tool concerns for ONE
 * resource, and must keep merging.
 */
function spansMultipleResources(bucket: Concern[]): boolean {
  const seen = new Set<string>();
  for (const c of bucket) {
    const key = `${c.source} ${bareRule(c.rule_id)}`;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

function maxSeverity(concerns: Concern[]): Concern {
  return concerns.reduce((a, b) => (SEVERITY_RANK[b.severity] > SEVERITY_RANK[a.severity] ? b : a));
}

/**
 * Collapse cross-scanner duplicates. Concerns sharing a canonical class + file,
 * reported by ≥2 DIFFERENT tools, merge into one (highest severity wins, the
 * canonical title is used, `flagged_by` lists every contributing tool). Concerns
 * with a class but only one tool are tagged (class + `flagged_by`) but kept
 * separate; concerns with no canonical class pass through untouched. Input order
 * is otherwise preserved.
 */
export function dedupeCrossScanner(concerns: Concern[]): Concern[] {
  const groups = new Map<string, Concern[]>();
  const passthrough: Concern[] = [];
  const order: string[] = [];

  for (const c of concerns) {
    const cls = canonicalClassOf(c);
    if (!cls) {
      passthrough.push(c);
      continue;
    }
    const key = `${cls} ${c.location.file}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(c);
    else {
      groups.set(key, [c]);
      order.push(key);
    }
  }

  const merged: Concern[] = [];
  for (const key of order) {
    const bucket = groups.get(key) ?? [];
    const cls = key.split(" ")[0] ?? "";
    const tools = Array.from(new Set(bucket.map((c) => c.source))).sort();
    // The ambiguity guard: when a bucket provably spans several resources, NOTHING
    // in it merges — without a resource address there is no way to pair tool A's
    // finding on resource 1 with tool B's on resource 1 rather than resource 2, and
    // a merge that collapses two real defects into one silently loses a finding.
    // Declining to merge costs duplicate noise in that one file; merging wrong
    // costs a missed misconfiguration.
    if (tools.length >= 2 && !spansMultipleResources(bucket)) {
      const rep = maxSeverity(bucket);
      merged.push({
        ...rep,
        evidence: CLASS_BY_ID.get(cls)?.title ?? rep.evidence,
        canonical_class: cls,
        flagged_by: tools,
      });
    } else {
      for (const c of bucket) merged.push({ ...c, canonical_class: cls, flagged_by: [c.source] });
    }
  }

  return [...merged, ...passthrough];
}
