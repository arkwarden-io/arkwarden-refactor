/**
 * Regenerates `src/mcp/terraform/checkovSeverities.ts`: a severity for every
 * checkov Terraform check.
 *
 * WHY. Open-source checkov reports no severity — the field is filled only when
 * a Prisma Cloud API key is configured, which would send scan data out and cost
 * money. Every checkov finding therefore read `medium`, and a misconfiguration
 * only checkov catches could never fail the gate however serious it was.
 *
 * HOW EACH CHECK IS RATED, in order:
 *
 *   1. `OVERRIDES` below — checks a reviewer rated by hand.
 *   2. The severity trivy gives the same misconfiguration, where the
 *      cross-scanner taxonomy (`taxonomy.ts`) maps the checkov check to a trivy
 *      check. trivy's ratings come from its MIT-licensed `trivy-checks` repo.
 *   3. The first of `RULES` whose pattern matches the check's title.
 *   4. `medium` — what every checkov finding read before.
 *
 * Inputs are pinned (`CHECKOV_REF`, `TRIVY_CHECKS_REF`) so a run is
 * reproducible; bump them to pick up new checks. The output records each
 * check's basis beside it, so a reviewer can see why a check rates as it does.
 *
 * - run: `pnpm run gen:checkov-severities`
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CANONICAL_CLASSES } from "#app/mcp/terraform/taxonomy";
import type { Severity } from "#app/mcp/terraform/types";

/** the checkov release whose policy index is rated */
export const CHECKOV_REF = "3.3.22";
/** the trivy-checks commit whose severities seed the mapped checks */
export const TRIVY_CHECKS_REF = "3ae9f4cc196767047a2a1fdae2d24a82944dfd6b";

/** Checks rated by hand, where neither trivy nor the title rules fit. */
export const OVERRIDES: Readonly<Record<string, { severity: Severity; why: string }>> = {
  CKV_AWS_40: {
    severity: "low",
    why: "attaching policies to groups is an access-management convention",
  },
  CKV_AWS_93: { severity: "low", why: "a lockout is an operational risk, not an exposure" },
  CKV_AWS_127: {
    severity: "medium",
    why: "a certificate's issuer, not whether traffic is encrypted",
  },
  CKV2_AWS_42: {
    severity: "low",
    why: "a custom certificate is a branding choice; traffic is encrypted either way",
  },
  CKV2_AWS_71: {
    severity: "low",
    why: "a wildcard certificate widens what one key covers, not what is exposed",
  },
  CKV_AZURE_36: { severity: "low", why: "trusted Microsoft services is a connectivity setting" },
  CKV_AZURE_13: {
    severity: "medium",
    why: "the platform's sign-in layer; the app may authenticate itself",
  },
  CKV_AZURE_56: {
    severity: "medium",
    why: "the platform's sign-in layer; the function may authenticate itself",
  },
  CKV_GCP_59: { severity: "medium", why: "a SQL Server hardening flag" },
  CKV_LIN_2: {
    severity: "medium",
    why: "key-based access is the hardening; its absence is not an exposure",
  },
  CKV2_AWS_51: {
    severity: "medium",
    why: "mutual TLS on top of whatever authorization the API has",
  },
};

/**
 * Title rules, first match wins. Ordered so that a title naming both a severe
 * and a mild consequence takes the right one: the narrow exceptions (health
 * checks, egress, password policy) come before the broad patterns they would
 * otherwise fall into. Patterns run on the lowercased title with URLs removed.
 */
export const RULES: readonly { id: string; severity: Severity; pattern: RegExp }[] = [
  // configuration that mentions HTTP or TLS without being about exposure
  { id: "not-security", severity: "low", pattern: /health ?check|health reporting/ },
  // a credential in the configuration is exposed to everyone who can read the repo
  {
    id: "secret-in-config",
    severity: "critical",
    pattern:
      /hard[- ]?coded|plain ?text (password|secret|credential)|secrets? .*(exposed|in plain|untrusted)|expose[sd]? secrets|sensitive (credentials|information)|access key.*(secret key|exist)/,
  },
  // writable by anyone, administrative rights for everything, or root's own keys
  {
    id: "public-write-or-full-admin",
    severity: "critical",
    pattern:
      /public(ly)? writ|full ["']?\*-?\*["']? administrative|full administrative privileges|\*:\* administrative|root user .*access keys/,
  },
  // outbound to anywhere: the usual default, and not an inbound path
  { id: "egress", severity: "medium", pattern: /\begress\b|outbound|default route/ },
  // reachable from the internet
  {
    id: "internet-exposure",
    severity: "high",
    pattern:
      /0\.0\.0\.0|::\/0|unrestricted (ingress|access)|not (be )?public|public(ly)? (access|accessible|available|read|ip|network|endpoint)|accessible (to|from) (the )?public|open to the (world|internet)|allusers|anonymous|internet[- ]facing|exposed to the internet|from the internet|internet access|all traffic on|all ports|exposed publicly|set to public|\b(is|are) private\b|overly permissive|allow access to azure services|open access/,
  },
  // weaker-than-ideal password rules: one control among several
  {
    id: "password-policy",
    severity: "medium",
    pattern: /password policy|password (length|reuse|expir)/,
  },
  // a stronger identity provider or managed identity in place of a weaker one
  {
    id: "authentication-hardening",
    severity: "medium",
    pattern:
      /local (auth|authentication|users)|local_auth|shared key|azure ad|active directory|iam (database )?authentication|binary authori[sz]ation|rbac users|authorized ip|managed identit|kerberos|\bsso\b/,
  },
  // identity and access that grants more than intended
  {
    id: "over-broad-access",
    severity: "high",
    pattern:
      /wildcard|iam (role|policies|policy).*\*|privilege escalation|privileged|allowprivilegeescalation|assume ?role.*(any|all|\*)|admin(istrator)? (access|role|privileges|account)|administratoraccess|iamfullaccess|full iam|full access|elevated access|impersonate|root access|administrative privileges|custom subscription owner|cross[- ]account access|credentials exposure|data exfiltration|permissions management|any (aws )?principal|all \(\*\) actions|specific services or principals|cap_sys_admin|docker daemon socket|host (process|ipc|network)|\boidc\b/,
  },
  // authentication switched off or weakened
  {
    id: "authentication",
    severity: "high",
    pattern:
      /authenticat|authoriz|\bauth\b|authtype|\bmfa\b|multi[- ]factor|basic (auth|credentials)|token|rbac|is secured/,
  },
  // a version or endpoint with a known weakness
  {
    id: "known-weakness",
    severity: "high",
    pattern:
      /non vulnerable version|vulnerable version|exposed to .*vulnerab|legacy metadata|metadata service|imdsv[12]/,
  },
  // data readable in transit
  {
    id: "encryption-in-transit",
    severity: "high",
    pattern:
      /in transit|\btls\b|\bssl\b|https|secure (protocol|transport|cipher)|cipher|cypher|plain-?text|\bftp\b|telnet|over http\b|http (protocol|endpoint|proxies)|using http\b|use http\b|secure data transport|(modern|latest) security policy|cacert/,
  },
  // a key of the customer's own rather than the provider's: a governance choice
  {
    id: "customer-managed-key",
    severity: "low",
    pattern:
      /customer[- ]managed|\bcmk\b|customer master key|\bcmek\b|kms key|own key|key vault key/,
  },
  // data readable at rest
  { id: "encryption-at-rest", severity: "high", pattern: /encrypt/ },
  // what happened cannot be reconstructed, or a weakness goes unnoticed
  {
    id: "audit-logging",
    severity: "medium",
    pattern:
      /log|audit|trail|monitor|flow logs?|alert|threat detection|defender|guardduty|security hub|inspector|notification|vulnerability (assessment|scan)|image scanning/,
  },
  // data loss on deletion or corruption
  {
    id: "recoverability",
    severity: "medium",
    pattern:
      /backup|versioning|retention|deletion protection|point[- ]in[- ]time|recovery|snapshot|soft[- ]delete|purge protection|lifecycle|drop protection|recoverable/,
  },
  // network placement and segmentation short of internet exposure
  {
    id: "network-placement",
    severity: "medium",
    pattern:
      /vpc|subnet|private (endpoint|link|cluster|network)|firewall|network (policy|access|security)|security group|waf|ddos|virtual network/,
  },
  // housekeeping: availability, freshness, metadata
  {
    id: "hygiene",
    severity: "low",
    pattern:
      /\btags?\b|labels?|description|naming|multi[- ]?az|zone[- ]redundan|availability zone|replicat|auto(matic)? (minor )?(version )?upgrade|latest (version|platform)|deprecated|end[- ]of[- ]life|engine version|transfer acceleration|performance insights|enhanced monitoring|copy tags|x-ray|tracing|dead letter|concurrent execution|reserved concurrency|\bsla\b|\bsku\b|pricing tier/,
  },
];

const checkovIndexUrl = `https://raw.githubusercontent.com/bridgecrewio/checkov/${CHECKOV_REF}/docs/5.Policy%20Index/terraform.md`;
const trivyChecksUrl = `https://github.com/aquasecurity/trivy-checks/archive/${TRIVY_CHECKS_REF}.tar.gz`;

interface Rated {
  id: string;
  title: string;
  severity: Severity;
  basis: string;
}

/** checkov's Terraform checks from its generated policy index: id → title. */
export function parsePolicyIndex(markdown: string): Map<string, string> {
  const checks = new Map<string, string>();
  for (const line of markdown.split("\n")) {
    const cells = line.split("|").map((c) => c.trim());
    // | n | Id | Type | Entity | Policy | IaC | Resource Link |
    if (!/^\d+$/.test(cells[1] ?? "") || cells[6] !== "Terraform") continue;
    const id = cells[2] ?? "";
    if (id && !checks.has(id)) checks.set(id, cells[5] ?? "");
  }
  return checks;
}

/** trivy cloud check id (`aws-0107`) → severity, from each check's rego METADATA. */
export function trivySeverities(regoFiles: readonly string[]): Map<string, Severity> {
  const out = new Map<string, Severity>();
  for (const text of regoFiles) {
    const id = /^#\s+(?:avd_id|id):\s*(?:AVD-)?([A-Z]+-\d{4})\s*$/m.exec(text)?.[1];
    const severity = /^#\s+severity:\s*(\w+)/m.exec(text)?.[1]?.toLowerCase();
    if (id && severity && ["critical", "high", "medium", "low"].includes(severity)) {
      out.set(id.toLowerCase(), severity as Severity);
    }
  }
  return out;
}

const RANK: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

/** Rate every check; pure, so the rating logic is testable without a download. */
export function rateChecks(
  checks: ReadonlyMap<string, string>,
  trivy: ReadonlyMap<string, Severity>,
): Rated[] {
  const trivyFor = new Map<string, { severity: Severity; rule: string }>();
  for (const cls of CANONICAL_CLASSES) {
    // the most severe trivy member of the class speaks for it
    let best: { severity: Severity; rule: string } | undefined;
    for (const rule of cls.rules) {
      const severity = trivy.get(rule.replace(/^avd-/, ""));
      if (severity && (!best || RANK[severity] > RANK[best.severity])) {
        best = { severity, rule: rule.replace(/^avd-/, "").toUpperCase() };
      }
    }
    if (!best) continue;
    for (const rule of cls.rules) {
      if (rule.startsWith("ckv")) trivyFor.set(rule.toUpperCase(), best);
    }
  }
  return [...checks]
    .sort(([a], [b]) => compareIds(a, b))
    .map(([id, title]) => {
      const override = OVERRIDES[id];
      if (override)
        return { id, title, severity: override.severity, basis: `reviewed: ${override.why}` };
      const fromTrivy = trivyFor.get(id);
      if (fromTrivy)
        return { id, title, severity: fromTrivy.severity, basis: `trivy ${fromTrivy.rule}` };
      const text = title.toLowerCase().replace(/https?:\/\/\S+/g, "");
      const rule = RULES.find((r) => r.pattern.test(text));
      if (rule) return { id, title, severity: rule.severity, basis: rule.id };
      return { id, title, severity: "medium", basis: "default" };
    });
}

/** CKV_AWS_2 before CKV_AWS_10, then CKV2_ after CKV_. */
function compareIds(a: string, b: string): number {
  const [pa, na] = splitId(a);
  const [pb, nb] = splitId(b);
  return pa === pb ? na - nb : pa.localeCompare(pb, "en");
}
function splitId(id: string): [string, number] {
  const m = /^(.*)_(\d+)$/.exec(id);
  return m ? [m[1] as string, Number(m[2])] : [id, 0];
}

export function renderModule(rated: readonly Rated[]): string {
  const lines = rated.map(
    (r) => `  ${r.id}: "${r.severity}", // ${r.basis} — ${r.title.replace(/\s+/g, " ")}`,
  );
  return `// Generated by scripts/generate-checkov-severities.ts from checkov ${CHECKOV_REF}'s
// policy index and trivy-checks ${TRIVY_CHECKS_REF.slice(0, 12)}. Do not edit by
// hand: rate a check in the script's OVERRIDES and regenerate.
import type { Severity } from "#app/mcp/terraform/types";

/**
 * A severity for each checkov Terraform check, which open-source checkov does
 * not report. Each line names its basis: a reviewer's rating, the severity
 * trivy gives the same misconfiguration, a title rule, or the medium default.
 */
export const CHECKOV_SEVERITIES: Readonly<Record<string, Severity>> = {
${lines.join("\n")}
};
`;
}

function walkRego(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkRego(p));
    else if (e.name.endsWith(".rego") && !e.name.endsWith("_test.rego")) {
      out.push(readFileSync(p, "utf-8"));
    }
  }
  return out;
}

async function main(): Promise<void> {
  const index = await fetch(checkovIndexUrl);
  if (!index.ok) throw new Error(`checkov policy index: HTTP ${index.status}`);
  const checks = parsePolicyIndex(await index.text());

  const work = mkdtempSync(join(tmpdir(), "trivy-checks-"));
  try {
    const archive = await fetch(trivyChecksUrl);
    if (!archive.ok) throw new Error(`trivy-checks: HTTP ${archive.status}`);
    writeFileSync(join(work, "checks.tgz"), Buffer.from(await archive.arrayBuffer()));
    execFileSync("tar", ["-xzf", "checks.tgz"], { cwd: work });
    const root = readdirSync(work).find((n) => n.startsWith("trivy-checks-")) ?? "";
    const rated = rateChecks(
      checks,
      trivySeverities(walkRego(join(work, root, "checks", "cloud"))),
    );

    const here = dirname(fileURLToPath(import.meta.url));
    writeFileSync(
      join(here, "..", "src", "mcp", "terraform", "checkovSeverities.ts"),
      renderModule(rated),
    );
    const tally = new Map<string, number>();
    for (const r of rated) {
      const key = `${r.severity.padEnd(8)} ${r.basis.startsWith("trivy") ? "trivy" : r.basis}`;
      tally.set(key, (tally.get(key) ?? 0) + 1);
    }
    console.log(`rated ${rated.length} checks`);
    for (const [k, n] of [...tally].sort()) console.log(`  ${k}: ${n}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
