import { type } from "arktype";
import { BLOCK_LABEL, unquoteLabel } from "#app/mcp/terraform/hcl";
import { buildConcern, type Concern, type Severity } from "#app/mcp/terraform/types";
import { neutralizeOptional } from "#app/mcp/untrustedContent";

/**
 * Ingest EXTERNAL findings — a CSPM / cloud-security alert feed the customer already
 * produces (Wiz, Orca, Prisma, or any tool) — and tie each alert back to the exact
 * Terraform resource in the repo, so a runtime cloud finding can enter the normal
 * remediation loop WITHOUT Infraweaver ever holding a cloud credential. The customer's
 * CSPM holds the creds and emits the alerts; we only consume its output.
 *
 * The crux is the mapping: a CSPM alert is keyed by a live cloud resource (an ARN /
 * resource id), not a `file:line`. This module builds a line-aware index of the
 * repo's `resource` blocks and correlates each alert to one of them, so the alert
 * becomes a `Concern` with a real `location`. Alerts that can't be tied to a resource
 * in code are reported separately (never silently dropped, never fabricated).
 *
 * Provenance: a mapped alert becomes a `reviewer`-source concern (the existing class
 * for findings whose originating tool Infraweaver does not re-run). It is therefore
 * honestly `not-code-verifiable` by the `✗→✓` re-scan — the same treatment a
 * reviewer/tfsec finding gets — unless its misconfig class also fires a local scanner
 * rule. Pure: no filesystem, no network (the tool wrapper supplies the file bodies).
 */

// --- external-findings file schema -------------------------------------------

const ExternalResource = type({
  /** A direct Terraform address, e.g. `aws_s3_bucket.logs` (module prefixes are
   *  tolerated — only the final `type.name` is matched). Highest-confidence key. */
  "address?": "string",
  "type?": "string",
  "name?": "string",
  /** A cloud resource id / name (e.g. the bucket name) used to correlate by value. */
  "id?": "string",
  /** A cloud ARN — correlated by looking for a resource whose identifier is a suffix. */
  "arn?": "string",
  /** Cloud TAG VALUES (lower-cased) offered as a last-resort correlation hint,
   *  e.g. a `Name` tag that also appears in the resource block. Lowest priority
   *  and deliberately strict: see the tag pass in `matchResource`. */
  "tags?": "string[]",
});

const ExternalFinding = type({
  /** The external tool's rule / policy id — provenance is preserved in `rule_id`. */
  rule_id: "string",
  /** The CSPM / tool name (wiz | orca | prisma | ...), prefixed onto the rule. */
  "provider?": "string",
  "severity?": "string",
  "title?": "string",
  "message?": "string",
  "remediation?": "string",
  "resource?": ExternalResource,
});

export const ExternalFindingsFile = type({
  "schema?": "string",
  findings: ExternalFinding.array(),
});

export type ExternalFinding = typeof ExternalFinding.infer;

/** True for a parsed object that looks like an external-findings feed (vs a SARIF or
 *  reviewer findings.json), so a dispatcher can route it. */
export function isExternalFindings(parsed: unknown): boolean {
  if (typeof parsed !== "object" || parsed === null) return false;
  const findings = (parsed as { findings?: unknown }).findings;
  if (!Array.isArray(findings)) return false;
  // A reviewer findings.json also has `findings`; disambiguate on the external shape
  // (an explicit schema tag, or a `resource`/`provider`/`rule_id` on the first item).
  const schema = (parsed as { schema?: unknown }).schema;
  if (typeof schema === "string" && schema.startsWith("infraweaver.external-findings")) return true;
  const first = findings[0] as Record<string, unknown> | undefined;
  if (!first) return false;
  return "resource" in first || "provider" in first || "rule_id" in first;
}

// --- line-aware Terraform resource index -------------------------------------

export interface TfResourceEntry {
  /** `type.name` — the Terraform address of the block. */
  address: string;
  type: string;
  name: string;
  file: string;
  /** 1-based line of the `resource "type" "name" {` header. */
  line: number;
  /** String-literal values inside the block body (bucket names, tags, ids) — the
   *  values a CSPM alert's cloud id / ARN is correlated against. Lower-cased. */
  identifiers: string[];
}

const RESOURCE_HEADER = new RegExp(
  String.raw`(^|\n)([ \t]*)resource\s+(${BLOCK_LABEL})\s+(${BLOCK_LABEL})\s*\{`,
  "g",
);

/** Collect the string literals inside the block that opens at `openBraceIdx`, scanning
 *  to the matching close brace (approximate — good enough to correlate an id/ARN). */
function collectBlockIdentifiers(hcl: string, openBraceIdx: number): string[] {
  const ids: string[] = [];
  let depth = 0;
  for (let i = openBraceIdx; i < hcl.length; i++) {
    const c = hcl[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) break;
    } else if (c === '"') {
      let j = i + 1;
      let value = "";
      while (j < hcl.length && hcl[j] !== '"') {
        if (hcl[j] === "\\") j++;
        value += hcl[j] ?? "";
        j++;
      }
      if (value) ids.push(value.toLowerCase());
      i = j;
    }
  }
  return ids;
}

/** Build a line-aware index of every `resource` block across the given `.tf` files. */
export function indexTfResources(
  files: ReadonlyArray<{ file: string; hcl: string }>,
): TfResourceEntry[] {
  const index: TfResourceEntry[] = [];
  for (const { file, hcl } of files) {
    RESOURCE_HEADER.lastIndex = 0;
    let m: RegExpExecArray | null;
    // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
    while ((m = RESOURCE_HEADER.exec(hcl)) !== null) {
      if (m[3] === undefined || m[4] === undefined) continue;
      const type = unquoteLabel(m[3]);
      const name = unquoteLabel(m[4]);
      const headerStart = m.index + (m[1] ? m[1].length : 0);
      const line = hcl.slice(0, headerStart).split("\n").length;
      const openBraceIdx = hcl.indexOf("{", m.index);
      const identifiers = openBraceIdx >= 0 ? collectBlockIdentifiers(hcl, openBraceIdx) : [];
      index.push({
        address: `${type}.${name}`,
        type,
        name,
        file,
        line,
        identifiers,
      });
    }
  }
  return index;
}

// --- mapping -----------------------------------------------------------------

/** The final `type.name` of a possibly module-qualified address. */
function bareAddress(address: string): string {
  const parts = address.split(".");
  // `module.x.aws_s3_bucket.logs` → `aws_s3_bucket.logs`; `aws_s3_bucket.logs` → same.
  return parts.length >= 2 ? parts.slice(-2).join(".") : address;
}

/** Correlate one external finding to a resource block, best key first. Returns the
 *  matched entry, or null when the alert can't be tied to code. */
export function matchResource(
  finding: ExternalFinding,
  index: TfResourceEntry[],
): TfResourceEntry | null {
  const r = finding.resource;
  if (!r) return null;

  // 1. Explicit Terraform address.
  if (r.address) {
    const want = bareAddress(r.address);
    const hit = index.find((e) => e.address === want);
    if (hit) return hit;
  }

  // 2. type + name.
  if (r.type && r.name) {
    const hit = index.find((e) => e.type === r.type && e.name === r.name);
    if (hit) return hit;
  }

  // 3. type + a cloud id / ARN correlated against the block's identifier values.
  // ARN matching is SEGMENT-exact (split on `:` and `/`), never substring — an
  // unanchored `includes` would let an incidental literal like `"private"` in one
  // block claim `arn:aws:s3:::private-bucket` and pin the alert to the wrong
  // resource. Wrong-file mapping is worse than honest `unmapped`.
  const idNeedle = r.id?.toLowerCase();
  const arn = r.arn?.toLowerCase();
  const arnSegments = arn ? new Set(arn.split(/[:/]/).filter(Boolean)) : null;
  if (idNeedle || arnSegments) {
    const candidates = r.type ? index.filter((e) => e.type === r.type) : index;
    const hit = candidates.find((e) =>
      e.identifiers.some((v) => (idNeedle && v === idNeedle) || arnSegments?.has(v) === true),
    );
    if (hit) return hit;
  }

  // 4. Tag hints — lowest priority, for feeds (Prowler) whose alerts carry cloud
  // tags but no ARN our source happens to contain. Callers must supply only
  // IDENTITY-bearing tag values (a `Name` tag), never descriptive ones: if
  // "production" happens to appear in exactly one block, a descriptive-tag pass
  // would pin every finding tagged `env=production` to that one resource. A value
  // must match a block's string literal EXACTLY, and the hits across ALL tags
  // must resolve to exactly one resource — deciding per-tag would make the answer
  // depend on label order when two tags each uniquely hit different resources.
  // Any ambiguity yields `unmapped`, never a coin-flip between candidates.
  const tags = r.tags?.map((t) => t.toLowerCase()).filter((t) => t.length >= 4) ?? [];
  if (tags.length > 0) {
    const hits = new Set<TfResourceEntry>();
    for (const tag of tags) {
      for (const e of index) if (e.identifiers.includes(tag)) hits.add(e);
    }
    if (hits.size === 1) return [...hits][0] as TfResourceEntry;
  }

  return null;
}

/** Why an alert couldn't be mapped to a resource in code (for honest reporting). */
interface UnmappedFinding {
  rule_id: string;
  provider: string | null;
  resource: ExternalFinding["resource"] | null;
  reason: string;
}

export interface MappedExternalFindings {
  concerns: Concern[];
  unmapped: UnmappedFinding[];
}

const SEVERITY_WORDS: Record<string, Severity> = {
  critical: "critical",
  high: "high",
  medium: "medium",
  moderate: "medium",
  low: "low",
  info: "info",
  informational: "info",
  none: "info",
};

/** Normalise an external severity string (word or numeric CVSS) to our scale. */
export function normalizeExternalSeverity(raw: string | undefined): Severity {
  if (!raw) return "medium";
  const word = SEVERITY_WORDS[raw.trim().toLowerCase()];
  if (word) return word;
  const num = Number(raw);
  if (Number.isFinite(num)) {
    if (num >= 9) return "critical";
    if (num >= 7) return "high";
    if (num >= 4) return "medium";
    if (num > 0) return "low";
  }
  return "medium";
}

/** A safe bare-rule token: `<provider>-<external rule id>`, provider omitted when absent. */
function ruleToken(finding: ExternalFinding): string {
  const provider = finding.provider?.trim().toLowerCase();
  const base = finding.rule_id.trim();
  const combined = provider ? `${provider}-${base}` : base;
  // Keep it a clean rule token (no `:` so `reviewer:<rule>` stays unambiguous).
  return combined.replace(/[:\s]+/g, "-");
}

/**
 * Turn a batch of external findings into `reviewer`-source concerns by mapping each
 * to its Terraform resource. Unmappable alerts are returned separately so the caller
 * can report them honestly rather than drop them.
 */
export function mapExternalFindings(
  findings: ReadonlyArray<ExternalFinding>,
  index: TfResourceEntry[],
): MappedExternalFindings {
  const concerns: Concern[] = [];
  const unmapped: UnmappedFinding[] = [];
  for (const finding of findings) {
    const match = matchResource(finding, index);
    if (!match) {
      unmapped.push({
        rule_id: finding.rule_id,
        provider: finding.provider ?? null,
        resource: finding.resource ?? null,
        reason: finding.resource
          ? "no Terraform resource in the repo matched this alert's cloud resource"
          : "the alert carries no resource identifier to map",
      });
      continue;
    }
    // LLM01: `title` / `message` / `remediation` are free text from a
    // third-party feed — the least-obvious attacker-influenced channel into the
    // agent's context, and from there into PR bodies, review comments and
    // SARIF, all of which render Markdown and some HTML. Neutralise the markup
    // where the text ENTERS our data model, so every downstream surface is
    // covered once instead of each having to remember. See mcp/untrustedContent.ts.
    const evidence =
      neutralizeOptional(finding.title) ?? neutralizeOptional(finding.message) ?? finding.rule_id;
    concerns.push(
      buildConcern({
        source: "reviewer",
        rule: ruleToken(finding),
        file: match.file,
        line: match.line,
        severity: normalizeExternalSeverity(finding.severity),
        category: "security",
        evidence,
        remediation_hint: neutralizeOptional(finding.remediation),
      }),
    );
  }
  return { concerns, unmapped };
}
