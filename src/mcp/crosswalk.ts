import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import type { Concern } from "#app/mcp/terraform/types";
import {
  type ConcernVerificationStatus,
  concernVerificationStatus,
} from "#app/mcp/terraform/verification";
import { log } from "#app/utils/cli";

/**
 * Compliance crosswalk ("explain like I'm the auditor", the
 * seed of the moat). Maps a best-practice concern → the control families
 * it touches across UK public-sector + general frameworks, so a remediation can
 * be narrated to an assessor in their own language ("this closes NCSC Cloud
 * Principle 2 / Cyber Essentials Secure Configuration") rather than as a raw
 * scanner rule id.
 *
 * SCOPE / HONESTY: this is a deterministic STARTER rule-pack keyed on the
 * defect's THEME (encryption, public exposure, least-privilege, logging, …),
 * not a certified control-by-control mapping. The durable product is a
 * versioned, framework-revision-pinned crosswalk — so every mapping
 * carries the pack version + date and is labelled indicative, never an audit
 * verdict. No open crosswalk to UK frameworks exists; this is the wedge.
 */

export const CROSSWALK_VERSION = "0.2.0";
/** the date this rule-pack's framework references were last reviewed (absolute). */
export const CROSSWALK_REVIEWED = "2026-06-19";

export interface ControlRef {
  /** the framework, e.g. "NCSC Cloud Security Principles". */
  framework: string;
  /** the control id within that framework, e.g. "Principle 2". */
  control: string;
  /** the control's short title. */
  title: string;
}

/** a theme of defect, the signals that identify it, and the controls it maps to. */
interface CrosswalkRule {
  theme: string;
  /** lowercased substrings that, if any appears in the rule_id/evidence, match. */
  signals: string[];
  controls: ControlRef[];
}

// The starter rule-pack. Themes are matched against the concern's rule_id +
// evidence (lowercased). Ordered most-specific first; a concern can match
// several themes (their controls are unioned). Kept deliberately small and
// auditable — each control ref is a real, citable control family.
const CROSSWALK: CrosswalkRule[] = [
  {
    theme: "encryption-at-rest",
    // NB avoid the bare token "sse" — it's a substring of "essential"/"asset"
    // and would false-match; use the explicit phrases instead.
    signals: [
      "encrypt",
      "kms",
      "server-side encryption",
      "server_side_encryption",
      "sse_algorithm",
      "at rest",
      "at-rest",
      "unencrypted",
    ],
    controls: [
      {
        framework: "NCSC Cloud Security Principles",
        control: "Principle 1",
        title: "Data in transit protection",
      },
      {
        framework: "Cyber Essentials",
        control: "Secure Configuration",
        title: "Secure configuration",
      },
      { framework: "CIS Controls v8", control: "3.11", title: "Encrypt sensitive data at rest" },
      {
        framework: "NHS DSPT",
        control: "Standard 1",
        title: "Personal confidential data protected",
      },
    ],
  },
  {
    theme: "encryption-in-transit",
    signals: ["tls", "ssl", "https", "in transit", "in-transit", "insecure protocol", "http "],
    controls: [
      {
        framework: "NCSC Cloud Security Principles",
        control: "Principle 1",
        title: "Data in transit protection",
      },
      { framework: "CIS Controls v8", control: "3.10", title: "Encrypt sensitive data in transit" },
    ],
  },
  {
    theme: "public-exposure",
    signals: ["public", "0.0.0.0/0", "publicly", "anonymous", "open to the internet", "ingress"],
    controls: [
      {
        framework: "NCSC Cloud Security Principles",
        control: "Principle 9",
        title: "Secure user management / network separation",
      },
      {
        framework: "Cyber Essentials",
        control: "Firewalls",
        title: "Boundary firewalls and internet gateways",
      },
      {
        framework: "CIS Controls v8",
        control: "4.4",
        title: "Implement and manage a firewall on servers",
      },
      {
        framework: "Secure by Design",
        control: "SbD-7",
        title: "Protect data in transit and at rest",
      },
    ],
  },
  {
    theme: "least-privilege",
    signals: [
      "iam",
      "wildcard",
      "least privilege",
      "least-privilege",
      "policy",
      "admin",
      "privilege",
      "*:*",
      "role",
    ],
    controls: [
      {
        framework: "NCSC Cloud Security Principles",
        control: "Principle 9",
        title: "Secure user management",
      },
      {
        framework: "Cyber Essentials",
        control: "User Access Control",
        title: "User access control",
      },
      {
        framework: "CIS Controls v8",
        control: "6.8",
        title: "Define and maintain role-based access control",
      },
      { framework: "NHS DSPT", control: "Standard 4", title: "Managing access" },
    ],
  },
  {
    theme: "logging-audit",
    // NB avoid the bare token "log" — it's a substring of "catalog"/"blog" and
    // would false-match; use the explicit phrases/longer tokens instead.
    signals: [
      "logging",
      "log group",
      "audit",
      "cloudtrail",
      "flow log",
      "access log",
      "monitoring",
      "cloudwatch",
    ],
    controls: [
      {
        framework: "NCSC Cloud Security Principles",
        control: "Principle 13",
        title: "Audit information and alerting",
      },
      { framework: "CIS Controls v8", control: "8.2", title: "Collect audit logs" },
      { framework: "NHS DSPT", control: "Standard 7", title: "Continuity planning / monitoring" },
      { framework: "SOC 2", control: "CC7.2", title: "Security monitoring" },
    ],
  },
  {
    theme: "backup-resilience",
    signals: ["versioning", "backup", "snapshot", "retention", "deletion protection", "multi-az"],
    controls: [
      {
        framework: "NCSC Cloud Security Principles",
        control: "Principle 2",
        title: "Asset protection and resilience",
      },
      { framework: "NHS DSPT", control: "Standard 7", title: "Continuity planning" },
      { framework: "CIS Controls v8", control: "11.2", title: "Perform automated backups" },
    ],
  },
  {
    theme: "secrets-management",
    signals: ["secret", "credential", "password", "hardcoded", "plaintext", "access key", "token"],
    controls: [
      {
        framework: "NCSC Cloud Security Principles",
        control: "Principle 10",
        title: "Identity and authentication",
      },
      { framework: "CIS Controls v8", control: "16.4", title: "Securely store credentials" },
      {
        framework: "Cyber Essentials",
        control: "Secure Configuration",
        title: "Secure configuration",
      },
    ],
  },
  {
    theme: "network-segmentation",
    // internal segmentation (vs the internet-facing "public-exposure" theme):
    // NB avoid the bare token "tag"/"acl" — use explicit phrases.
    signals: [
      "security group",
      "network acl",
      "nacl",
      "subnet",
      "vpc peering",
      "unrestricted egress",
      "egress to 0.0.0.0/0",
    ],
    controls: [
      {
        framework: "NCSC Cloud Security Principles",
        control: "Principle 9",
        title: "Network separation",
      },
      {
        framework: "CIS Controls v8",
        control: "12.2",
        title: "Establish and maintain a secure network architecture",
      },
      { framework: "Secure by Design", control: "SbD-5", title: "Segment networks" },
    ],
  },
  {
    theme: "mfa-strong-auth",
    signals: [
      "mfa",
      "multi-factor",
      "multi factor",
      "password policy",
      "root account",
      "root user",
      "console access",
    ],
    controls: [
      {
        framework: "Cyber Essentials",
        control: "User Access Control",
        title: "User access control",
      },
      {
        framework: "CIS Controls v8",
        control: "6.5",
        title: "Require MFA for administrative access",
      },
      {
        framework: "NCSC Cloud Security Principles",
        control: "Principle 10",
        title: "Identity and authentication",
      },
      { framework: "NHS DSPT", control: "Standard 4", title: "Managing access" },
    ],
  },
  {
    theme: "patch-currency",
    signals: [
      "deprecated",
      "outdated",
      "end of life",
      "end-of-life",
      "unsupported",
      "legacy runtime",
    ],
    controls: [
      {
        framework: "Cyber Essentials",
        control: "Security Update Management",
        title: "Security update management",
      },
      {
        framework: "CIS Controls v8",
        control: "7.3",
        title: "Perform automated operating system patch management",
      },
      {
        framework: "NCSC Cloud Security Principles",
        control: "Principle 5",
        title: "Operational security",
      },
    ],
  },
  {
    theme: "container-hardening",
    // Covers Terraform ECS/EKS AND the multi-language Assess formats — Kubernetes
    // manifests, Helm charts, and Dockerfiles (trivy/checkov emit these prose
    // strings). NB "root user" is deliberately NOT here (it's an AWS-root signal
    // under mfa-strong-auth); dockerfile "runs as root" uses "run as root" /
    // "runasnonroot" instead so the two don't cross-match.
    signals: [
      "privileged",
      "container",
      "ecs task",
      "fargate",
      "kubernetes",
      "pod security",
      "host network",
      "hostpath",
      "runasnonroot",
      "run as root",
      "running as root",
      "allowprivilegeescalation",
      "privilege escalation",
      "readonlyrootfilesystem",
      "securitycontext",
      "security context",
      "linux capabilities",
      "add capabilities",
      "healthcheck",
      "latest tag",
      "image tag",
      "seccomp",
      "apparmor",
    ],
    controls: [
      {
        framework: "NCSC Cloud Security Principles",
        control: "Principle 5",
        title: "Operational security",
      },
      {
        framework: "CIS Controls v8",
        control: "4.1",
        title: "Establish and maintain a secure configuration process",
      },
      { framework: "Secure by Design", control: "SbD-3", title: "Minimise the attack surface" },
    ],
  },
  {
    theme: "resource-governance",
    // governance / asset hygiene (tagging, naming) — matches real scanner prose
    // ("resource is not tagged") without the bare token "tag" (substring of "stage").
    signals: [
      "not tagged",
      "untagged",
      "tagging",
      "missing tag",
      "required tags",
      "naming convention",
    ],
    controls: [
      {
        framework: "NCSC Cloud Security Principles",
        control: "Principle 2",
        title: "Asset protection and resilience",
      },
      {
        framework: "CIS Controls v8",
        control: "1.1",
        title: "Establish and maintain detailed enterprise asset inventory",
      },
      {
        framework: "GDS Service Standard",
        control: "Point 14",
        title: "Operate a reliable service",
      },
    ],
  },
];

/**
 * Map a single concern to the indicative control references it touches. Matches
 * the concern's `rule_id` + `evidence` (and an optional `category`) against the
 * crosswalk themes; unions the controls of every theme that fires. Pure.
 * Returns an empty array when nothing matches (honest — better than a forced
 * mapping). De-duplicates identical control refs.
 */
export function mapConcernToControls(concern: {
  rule_id: string;
  evidence: string;
  category?: string;
}): { themes: string[]; controls: ControlRef[] } {
  const haystack = `${concern.rule_id} ${concern.evidence}`.toLowerCase();
  const themes: string[] = [];
  const controls: ControlRef[] = [];
  const seen = new Set<string>();
  for (const rule of CROSSWALK) {
    if (!rule.signals.some((s) => haystack.includes(s))) continue;
    themes.push(rule.theme);
    for (const c of rule.controls) {
      const key = `${c.framework}|${c.control}`;
      if (seen.has(key)) continue;
      seen.add(key);
      controls.push(c);
    }
  }
  return { themes, controls };
}

/**
 * Authored mapping from a defect THEME → the maintained Cloud crosswalk PACK
 * control ids it evidences (terramend-ui `src/features/crosswalk/pack.ts`). This
 * is the engine⇄Cloud JOIN KEY: a reported finding carries these ids in its
 * `compliance[]`, so the Cloud `/compliance` verdicts and the required-control
 * violation detection bind to REAL findings (without it they keyed on engine
 * control names and never joined the pack's ids — the C1 divergence).
 *
 * HAND-SYNCED with pack.ts, exactly like the report wire schema — every id here
 * must exist there. The engine themes are coarser than the pack's controls, so a
 * theme fans out to every control it plausibly evidences (conservative: an
 * exposure finding lights all boundary/exposure controls rather than risk a false
 * pass on a related one). A theme with no honest pack control maps to `[]` — we
 * emit NOTHING rather than mis-attribute (vuln-management, key-rotation and
 * malware controls have no code-verifiable theme and stay unmapped).
 */
const THEME_TO_PACK_CONTROLS: Record<string, string[]> = {
  // encryption at rest → CE A2.1, ISO A.8.24, NCSC P2.
  "encryption-at-rest": ["A2.1", "A.8.24", "P2"],
  // in-transit has no CE/ISO-pinned control here → NCSC P1 only.
  "encryption-in-transit": ["P1"],
  // boundary + public storage exposure across all three frameworks.
  "public-exposure": ["A1.1", "A1.2", "A2.3", "A.8.20", "A.5.23", "P5"],
  "least-privilege": ["A4.1", "A.5.15", "P9"],
  // secure configuration & logging (CE A2.2 explicitly covers logging).
  "logging-audit": ["A2.2", "A.8.16", "P13"],
  // resilience maps onto NCSC P2 (asset protection & resilience).
  "backup-resilience": ["P2"],
  // hardcoded secrets are a secure-configuration failure (CE A2.2).
  "secrets-management": ["A2.2"],
  // internal segmentation lights the boundary-firewall + network controls.
  "network-segmentation": ["A1.1", "A1.2", "P5"],
  // MFA / strong auth maps onto user-access control + identity.
  "mfa-strong-auth": ["A4.1", "P9"],
  // privileged/over-broad container config is a secure-configuration failure.
  "container-hardening": ["A2.2"],
  // patch-currency + governance/tagging have no code-verifiable pack control here
  // → emit NOTHING rather than mis-attribute (kept honest; theme still narrates in
  // the engine-native crosswalk above).
  "patch-currency": [],
  "resource-governance": [],
};

/** The maintained-pack control ids a concern's themes evidence (deduped, sorted).
 *  Empty when nothing maps. Pure. See {@link THEME_TO_PACK_CONTROLS}. */
function packControlsForThemes(themes: string[]): string[] {
  const ids = new Set<string>();
  for (const theme of themes) {
    for (const id of THEME_TO_PACK_CONTROLS[theme] ?? []) ids.add(id);
  }
  return [...ids].sort();
}

/**
 * The maintained Cloud-pack control ids a single concern maps to — the values
 * the cloud report puts in each finding's `compliance[]` so the dashboard's
 * control verdicts and required-control gate join on real findings. Pure.
 */
export function packControlsForConcern(concern: {
  rule_id: string;
  evidence: string;
  category?: string;
}): string[] {
  return packControlsForThemes(mapConcernToControls(concern).themes);
}

export interface ConcernForCrosswalk {
  id: string;
  rule_id: string;
  evidence: string;
  category?: string;
  severity?: string;
  location?: { file: string; line: number | null };
}

export interface CrosswalkEntry {
  concern_id: string;
  rule_id: string;
  themes: string[];
  controls: ControlRef[];
  /** the five-status verdict for this control statement: `fail` (code-verified
   * violation) or `not-code-verifiable` (a human-decision control the engine can
   * flag but not prove). Lets an assessor read the crosswalk honestly. */
  status: ConcernVerificationStatus;
}

export interface CrosswalkReport {
  version: string;
  reviewed: string;
  /** per-concern control mappings (only concerns that mapped to ≥1 control). */
  entries: CrosswalkEntry[];
  /** framework → the distinct controls this scan touched, for an auditor index. */
  by_framework: Record<string, { control: string; title: string }[]>;
  /** concerns that did not map to any control (honest coverage signal). */
  unmapped_concern_ids: string[];
}

/**
 * Build the auditor crosswalk for a set of concerns: per-concern control refs
 * plus a `by_framework` index (which controls this scan touched, deduped) and an
 * honest `unmapped` list. Pure + deterministic. Carries the pack version + date
 * so the report is reproducible and clearly indicative.
 */
export function buildCrosswalkReport(concerns: ConcernForCrosswalk[]): CrosswalkReport {
  const entries: CrosswalkEntry[] = [];
  const unmapped: string[] = [];
  const byFramework = new Map<string, Map<string, string>>();
  for (const c of concerns) {
    const { themes, controls } = mapConcernToControls(c);
    if (controls.length === 0) {
      unmapped.push(c.id);
      continue;
    }
    entries.push({
      concern_id: c.id,
      rule_id: c.rule_id,
      themes,
      controls,
      status: concernVerificationStatus(c).status,
    });
    for (const ctl of controls) {
      const map = byFramework.get(ctl.framework) ?? new Map<string, string>();
      if (!map.has(ctl.control)) map.set(ctl.control, ctl.title);
      byFramework.set(ctl.framework, map);
    }
  }
  const by_framework: Record<string, { control: string; title: string }[]> = {};
  for (const [framework, controls] of [...byFramework.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    by_framework[framework] = [...controls.entries()]
      .map(([control, title]) => ({ control, title }))
      .sort((a, b) => a.control.localeCompare(b.control));
  }
  return {
    version: CROSSWALK_VERSION,
    reviewed: CROSSWALK_REVIEWED,
    entries,
    by_framework,
    unmapped_concern_ids: unmapped,
  };
}

/**
 * The tokens a `required_controls` policy can match a concern on (lower-cased):
 * each mapped control's framework, control id, `framework|control` key and title,
 * the defect themes, AND the maintained-pack control ids the concern evidences.
 * So a policy entry can require a whole framework ("Cyber Essentials"), a single
 * control ("Secure Configuration" or "Cyber Essentials|Secure Configuration"), a
 * theme ("encryption-at-rest"), or a Cloud-pack control id ("A2.1") — the last is
 * what the Cloud "required controls" policy sends down via run-context. Pure.
 */
export function controlMatchTokens(concern: {
  rule_id: string;
  evidence: string;
  category?: string;
}): string[] {
  const { themes, controls } = mapConcernToControls(concern);
  const tokens = new Set<string>();
  for (const t of themes) tokens.add(t.toLowerCase());
  for (const c of controls) {
    tokens.add(c.framework.toLowerCase());
    tokens.add(c.control.toLowerCase());
    tokens.add(`${c.framework}|${c.control}`.toLowerCase());
    tokens.add(c.title.toLowerCase());
  }
  // The Cloud pack control ids (e.g. "A2.1") so an org's dashboard required-control
  // policy, delivered as pack ids over run-context, enforces in the CI gate.
  for (const id of packControlsForThemes(themes)) tokens.add(id.toLowerCase());
  return [...tokens];
}

/**
 * The OPEN concerns that map to at least one REQUIRED compliance control — these
 * fail the CI gate regardless of severity (the 2g-vi "required control" policy:
 * a CISO marks the controls that MUST stay clean, e.g. encryption-at-rest for
 * SOC 2). `required` is matched case-insensitively against each concern's
 * framework / control / `framework|control` / title / theme (see
 * `controlMatchTokens`). Suppressed (accepted) concerns never count. Pure.
 */
export function requiredControlViolations(concerns: Concern[], required: string[]): Concern[] {
  const wanted = new Set(required.map((r) => r.trim().toLowerCase()).filter(Boolean));
  if (wanted.size === 0) return [];
  return concerns.filter(
    (c) => !c.suppression && controlMatchTokens(c).some((token) => wanted.has(token)),
  );
}

export const ComplianceCrosswalkParams = type({
  concerns: type({
    id: type.string,
    rule_id: type.string,
    evidence: type.string,
    "category?": type.string,
    "severity?": type.string,
  })
    .array()
    .describe("the concerns to map (pass the `concerns` array from terraform_scan/read_findings)."),
});

export function ComplianceCrosswalkTool(ctx: LocalToolContext) {
  void ctx;
  return tool({
    name: "terraform_compliance_crosswalk",
    description:
      "Map a scan's concerns to the UK public-sector + general compliance controls they touch — NCSC " +
      "Cloud Security Principles, Cyber Essentials, NHS DSPT, Secure by Design, CIS Controls, SOC 2 — so a " +
      "remediation PR can be narrated to an ASSESSOR in their own framework. Pass the `concerns` from " +
      "terraform_scan/read_findings; returns a per-concern control mapping plus a `by_framework` index and an " +
      "honest `unmapped_concern_ids` list. The mapping is an INDICATIVE starter rule-pack (version + review " +
      "date included) keyed on the defect theme — cite it as 'indicative alignment', never an audit verdict.",
    parameters: ComplianceCrosswalkParams,
    execute: execute(async ({ concerns }) => {
      const report = buildCrosswalkReport(concerns as ConcernForCrosswalk[]);
      log.info(
        `» terraform_compliance_crosswalk: ${report.entries.length} mapped / ${report.unmapped_concern_ids.length} unmapped across ${Object.keys(report.by_framework).length} framework(s)`,
      );
      return toolOk({
        ...report,
        note: `Indicative crosswalk v${report.version} (reviewed ${report.reviewed}) — alignment guidance, not an audit verdict.`,
      });
    }),
  });
}