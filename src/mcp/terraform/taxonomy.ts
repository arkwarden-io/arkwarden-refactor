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
 * Scope: a curated table of high-value AWS, Azure and GCP misconfigs (the long tail and
 * further providers expand the table over time). The merge is conservative — it
 * only collapses concerns that share a canonical class AND a file AND were
 * reported by DIFFERENT tools, and it stands down entirely when the bucket
 * provably spans more than one resource ([[spansMultipleResources]]), so two
 * distinct resources in one file are never silently merged.
 */
import { type Concern, canonicalTrivyRule, SEVERITY_RANK } from "#app/mcp/terraform/types";

interface CanonicalClass {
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

  // ── GCP ──────────────────────────────────────────────────────────────────
  // Transcribed the same way (trivy-checks rego METADATA `custom.id` / `long_id`,
  // trivy's Terraform adapters for the resource types and defaults, checkov
  // check sources), never inferred. Only the long tfsec id is carried: trivy's
  // short aliases (`no-public-access`, `no-public-ingress`) collide across
  // checks. Deliberately EXCLUDED:
  //   - Kubernetes, entirely. trivy's Terraform adapter reads only
  //     `kubernetes_network_policy` (KUBE-0001/0002) and no CKV_K8S_* check
  //     targets it, so the two scanners never see the same resource.
  //   - avd-gcp-0072 (all ports, any source, egress included) and avd-gcp-0074
  //     (large port range) — not internet-exposure checks; trivy-only.
  //   - ckv_gcp_75 / 77 / 88 / 106 — ftp, mysql and http ports; a port-80 rule
  //     is not a port-22 finding, and trivy has no per-port equivalent.
  //   - ckv_gcp_114 — bucket public_access_prevention is a preventive setting,
  //     not a public grant.
  //   - avd-gcp-0048 (legacy metadata endpoints), ckv_gcp_68 / 72 (secure boot,
  //     integrity monitoring), ckv_gcp_100 (BigQuery table IAM), ckv_gcp_112 /
  //     ckv2_gcp_6 / ckv2_gcp_8 (KMS public access) — single-scanner.
  //   - ckv_gcp_31 — "default service account with FULL access", stricter than
  //     the default-service-account class.
  //   - avd-gcp-0064 + ckv_gcp_13 (legacy client auth) — they agree only on an
  //     explicit `issue_client_certificate = true`; checkov fails every cluster
  //     without the block and trivy also fires on basic auth.
  // Several trivy GCP checks emit one result per sub-item (per IAM member, NIC,
  // CIDR, source range, node pool), so one resource can fire the same rule
  // twice; spansMultipleResources then declines the merge, which is fail-safe.
  {
    id: "gcp-storage-uniform-access",
    title: "Cloud Storage bucket uniform bucket-level access disabled",
    rules: ["avd-gcp-0002", "ckv_gcp_29", "google-storage-enable-ubla"],
  },
  {
    // trivy also covers `_iam_policy` and skips IAM resources whose bucket is
    // not declared in the module; checkov fires on those regardless.
    id: "gcp-storage-public-access",
    title: "Cloud Storage bucket granted to allUsers/allAuthenticatedUsers",
    rules: ["avd-gcp-0001", "ckv_gcp_28", "google-storage-no-public-access"],
  },
  {
    // trivy reads a missing `ports` as all ports and a missing `source_ranges`
    // as 0.0.0.0/0; checkov needs both explicit. The common explicit rule fires
    // both. trivy's any-port check (avd-gcp-0027) on the same rule lands in its
    // own class below and is never absorbed here.
    id: "gcp-firewall-ssh-from-internet",
    title: "Firewall rule allows SSH (22) from the internet",
    rules: ["avd-gcp-0071", "ckv_gcp_2", "google-compute-restrict-ssh-access"],
  },
  {
    id: "gcp-firewall-rdp-from-internet",
    title: "Firewall rule allows RDP (3389) from the internet",
    rules: ["avd-gcp-0070", "ckv_gcp_3", "google-compute-no-open-rdp-access"],
  },
  {
    // ckv2_gcp_12 (protocol "all" from any IP) is a strict subset of
    // avd-gcp-0027 (any enforced ingress allow from any IP) — the same shape
    // as ckv_azure_11 inside avd-azu-0029 above.
    id: "gcp-firewall-unrestricted-ingress",
    title: "Firewall rule allows unrestricted ingress from any IP",
    rules: ["avd-gcp-0027", "ckv2_gcp_12", "google-compute-no-public-ingress"],
  },
  {
    // trivy's one check has two branches (public IPv4 enabled — the default —
    // and a public authorized network); checkov splits them into ckv_gcp_60 and
    // ckv_gcp_11, so both belong. Both branches hitting makes trivy fire twice.
    id: "gcp-sql-public-access",
    title: "Cloud SQL instance publicly reachable",
    rules: ["avd-gcp-0017", "ckv_gcp_11", "ckv_gcp_60", "google-sql-no-public-access"],
  },
  {
    id: "gcp-sql-require-ssl",
    title: "Cloud SQL instance does not require SSL/TLS",
    rules: ["avd-gcp-0015", "ckv_gcp_6", "google-sql-encrypt-in-transit-data"],
  },
  {
    // both checkov checks only test that `private_cluster_config` exists, so
    // they always fire together; trivy tests `enable_private_nodes` itself.
    id: "gke-private-nodes",
    title: "GKE cluster nodes are not private",
    rules: ["avd-gcp-0059", "ckv_gcp_25", "ckv_gcp_64", "google-gke-enable-private-cluster"],
  },
  {
    id: "gke-legacy-abac",
    title: "GKE legacy ABAC authorization enabled",
    rules: ["avd-gcp-0062", "ckv_gcp_7", "google-gke-use-rbac-permissions"],
  },
  {
    id: "gke-master-authorized-networks",
    title: "GKE master authorized networks not configured",
    rules: ["avd-gcp-0061", "ckv_gcp_20", "google-gke-enable-master-networks"],
  },
  {
    // a different defect from master authorized networks: an authorized
    // network that is itself public. checkov matches only a literal 0.0.0.0/0.
    id: "gke-public-control-plane",
    title: "GKE control plane reachable from a public network",
    rules: ["avd-gcp-0053", "ckv_gcp_18", "google-gke-no-public-control-plane"],
  },
  {
    // they overlap on the common case — `node_config` without workload
    // identity; checkov additionally fails a missing `node_config`.
    id: "gke-node-metadata-exposed",
    title: "GKE nodes expose instance metadata (GKE metadata server not enabled)",
    rules: ["avd-gcp-0057", "ckv_gcp_69", "google-gke-node-metadata-security"],
  },
  {
    id: "gke-shielded-nodes",
    title: "GKE shielded nodes disabled",
    rules: ["avd-gcp-0055", "ckv_gcp_71", "google-gke-node-shielding-enabled"],
  },
  {
    // trivy exempts autopilot and ADVANCED_DATAPATH clusters; checkov does not.
    id: "gke-network-policy",
    title: "GKE network policy not enabled",
    rules: ["avd-gcp-0056", "ckv_gcp_12", "google-gke-enable-network-policy"],
  },
  {
    id: "gcp-compute-serial-port",
    title: "VM instance serial port access enabled",
    rules: ["avd-gcp-0032", "ckv_gcp_35", "google-compute-no-serial-port"],
  },
  {
    id: "gcp-compute-oslogin-override",
    title: "VM instance overrides or disables OS Login",
    rules: ["avd-gcp-0036", "ckv_gcp_34", "google-compute-no-oslogin-override"],
  },
  {
    id: "gcp-compute-project-oslogin",
    title: "OS Login not enabled in project metadata",
    rules: ["avd-gcp-0042", "ckv_gcp_33", "google-compute-project-level-oslogin"],
  },
  {
    id: "gcp-compute-project-ssh-keys",
    title: "VM instance allows project-wide SSH keys",
    rules: ["avd-gcp-0030", "ckv_gcp_32", "google-compute-no-project-wide-ssh-keys"],
  },
  {
    // trivy fires once per network interface, checkov reads only the first.
    id: "gcp-compute-public-ip",
    title: "VM instance has a public (external) IP",
    rules: ["avd-gcp-0031", "ckv_gcp_40", "google-compute-no-public-ip"],
  },
  {
    id: "gcp-compute-ip-forwarding",
    title: "VM instance has IP forwarding enabled",
    rules: ["avd-gcp-0043", "ckv_gcp_36", "google-compute-no-ip-forwarding"],
  },
  {
    id: "gcp-compute-default-service-account",
    title: "VM instance uses the default service account",
    rules: ["avd-gcp-0044", "ckv_gcp_30", "google-compute-no-default-service-account"],
  },
  {
    // trivy fires only on an explicit period over 90 days; checkov also fails
    // a missing one. They overlap on the explicit case.
    id: "gcp-kms-key-rotation",
    title: "KMS crypto key not rotated within 90 days",
    rules: ["avd-gcp-0065", "ckv_gcp_43", "google-kms-rotate-kms-keys"],
  },
  {
    // trivy fires on allAuthenticatedUsers only; checkov also on allUsers.
    id: "gcp-bigquery-dataset-public",
    title: "BigQuery dataset granted to allAuthenticatedUsers/allUsers",
    rules: ["avd-gcp-0046", "ckv_gcp_15", "google-bigquery-no-public-access"],
  },
];

/** rule id (bare, lowercased) → canonical class id, built once from the table. */
const RULE_TO_CLASS: ReadonlyMap<string, string> = (() => {
  const m = new Map<string, string>();
  for (const c of CANONICAL_CLASSES) for (const r of c.rules) m.set(canonicalTrivyRule(r), c.id);
  return m;
})();

const CLASS_BY_ID: ReadonlyMap<string, CanonicalClass> = new Map(
  CANONICAL_CLASSES.map((c) => [c.id, c]),
);

/** Strip a scanner namespace and lowercase, folding both trivy id forms together
 *  ("trivy:AVD-AWS-0088" and "trivy:AWS-0088" → "avd-aws-0088"). */
function bareRule(ruleId: string): string {
  const idx = ruleId.indexOf(":");
  return canonicalTrivyRule(idx === -1 ? ruleId : ruleId.slice(idx + 1));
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

/**
 * The id each concern goes by once `dedupeCrossScanner` has run: its own, or, when it
 * merged into another tool's report of the same check, the id of the concern it merged
 * into. The fix loop's scan lists only the deduped set, so this is the id a person can
 * hand it (`fix #<id>`).
 */
export function crossScannerIds(concerns: Concern[]): Map<string, string> {
  const kept = new Map<string, string>();
  for (const c of dedupeCrossScanner(concerns)) {
    if ((c.flagged_by?.length ?? 0) >= 2) kept.set(`${c.canonical_class} ${c.location.file}`, c.id);
  }
  return new Map(
    concerns.map((c) => [c.id, kept.get(`${canonicalClassOf(c)} ${c.location.file}`) ?? c.id]),
  );
}
