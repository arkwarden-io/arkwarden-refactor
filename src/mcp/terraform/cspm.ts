import { posix } from "node:path";
import { type } from "arktype";
import {
  type ExternalFixProof,
  type FindingFix,
  type FixCandidate,
  MAX_LIVE_PER_FIX,
  planFixes,
  presentFix,
} from "#app/mcp/terraform/findingFix";
import {
  BLOCK_LABEL,
  maskNonCode,
  parseBlocks,
  topLevelAssignments,
  unquoteLabel,
} from "#app/mcp/terraform/hcl";
import {
  type IacInventory,
  type InventoryEntry,
  joinResource,
  splitAddress,
} from "#app/mcp/terraform/iacInventory";
import { crosswalkFor } from "#app/mcp/terraform/prowlerCrosswalk";
import { buildConcern, type Concern, type Severity } from "#app/mcp/terraform/types";
import { neutralizeCapped, neutralizeCappedOptional } from "#app/mcp/untrustedContent";

/**
 * Ingest EXTERNAL findings — a CSPM / cloud-security alert feed the customer already
 * produces (Wiz, Orca, Prisma, or any tool) — and tie each alert back to the exact
 * Terraform resource in the repo, so a runtime cloud finding can enter the normal
 * remediation loop WITHOUT ArkWarden ever holding a cloud credential. The customer's
 * CSPM holds the creds and emits the alerts; we only consume its output.
 *
 * The crux is the mapping: a CSPM alert is keyed by a live cloud resource (an ARN /
 * resource id), not a `file:line`. This module builds a line-aware index of the
 * repo's `resource` blocks and correlates each alert to one of them, so the alert
 * becomes a `Concern` with a real `location`. Alerts that can't be tied to a resource
 * in code are reported separately (never silently dropped, never fabricated).
 *
 * Provenance: a mapped alert becomes a `reviewer`-source concern (the existing class
 * for findings whose originating tool ArkWarden does not re-run). It is therefore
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
  /** The scanner's canonical resource id (an ARN, an ARM id, a Google full name).
   *  Joined to the IaC inventory's `uid`. */
  "uid?": "string",
  /** The scanner's cloud type (`AwsS3Bucket`), NOT a Terraform type. Only the
   *  inventory join reads it, to tell a bucket from a topic of the same name. */
  "cloud_type?": "string",
  /** Cloud account / subscription / project and region of the resource, so a name
   *  shared by two accounts or regions is not joined to the wrong one. */
  "account?": "string",
  "region?": "string",
  /** With `address`: the module call the resource is in, and the directory of the
   *  root that holds the call — what the IaC inventory says. An `address` plus a
   *  `path` is matched in that directory, through that module chain. */
  "module_address?": "string",
  "path?": "string",
  /** Cloud TAG VALUES (lower-cased) offered as a last-resort correlation hint,
   *  e.g. a `Name` tag that also appears in the resource block. Lowest priority
   *  and deliberately strict: see the tag pass in `matchResource`. */
  "tags?": "string[]",
});

const ExternalFinding = type({
  /** The external tool's rule / policy id — provenance is preserved in `rule_id`. */
  rule_id: "string",
  /** The tool's own id of THIS finding (a Prowler finding uid): one per resource, which the
   *  Cloud keys the finding's history on. */
  "uid?": "string",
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
  if (typeof schema === "string" && schema.startsWith("arkwarden.external-findings")) return true;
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
  for (const { file, hcl: raw } of files) {
    // headers are found with comments and heredoc bodies blanked (offsets kept): a
    // commented-out block is not a resource. identifiers still come from the raw text, where
    // a heredoc's quoted values (a policy's ARNs) are kept.
    const hcl = maskNonCode(raw);
    RESOURCE_HEADER.lastIndex = 0;
    let m: RegExpExecArray | null;
    // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
    while ((m = RESOURCE_HEADER.exec(hcl)) !== null) {
      if (m[3] === undefined || m[4] === undefined) continue;
      const type = unquoteLabel(m[3]);
      const name = unquoteLabel(m[4]);
      const headerStart = m.index + (m[1] ? m[1].length : 0);
      const line = hcl.slice(0, headerStart).split("\n").length;
      const openBraceIdx = m.index + m[0].length - 1;
      const identifiers = collectBlockIdentifiers(raw, openBraceIdx);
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

/** A `module "name" { source = … }` call, for walking an address's module chain. */
export interface TfModuleCall {
  name: string;
  file: string;
  /** 1-based line of the `module` header. */
  line: number;
  /** The `source` as written, or "" when the block has none. */
  source: string;
  /** The `version` as written, when the block has one (a registry module). */
  version?: string;
}

/** Index every `module` call across the given `.tf` files. */
export function indexTfModuleCalls(
  files: ReadonlyArray<{ file: string; hcl: string }>,
): TfModuleCall[] {
  const out: TfModuleCall[] = [];
  for (const { file, hcl } of files) {
    for (const block of parseBlocks(hcl, ["module"])) {
      const name = block.labels[0];
      if (!name) continue;
      const raw = topLevelAssignments(block.body).find((a) => a.name === "source")?.value ?? "";
      const version = /^"([^"]*)"$/.exec(
        topLevelAssignments(block.body).find((a) => a.name === "version")?.value ?? "",
      )?.[1];
      out.push({
        name,
        file,
        line: block.line,
        source: /^"([^"]*)"$/.exec(raw)?.[1] ?? "",
        ...(version ? { version } : {}),
      });
    }
  }
  return out;
}

const dirOf = (file: string): string => {
  const d = posix.dirname(file.replace(/\\/g, "/"));
  return d === "." ? "" : d;
};

/** A local module source (`./x`, `../x`) — the only kind whose code is in the repo. */
const isLocalSource = (source: string): boolean => /^\.{1,2}(\/|$)/.test(source);

/** Lookup tables over one index, built once however many findings are matched. */
interface Locator {
  modules: TfModuleCall[];
  resources: Map<string, TfResourceEntry[]>;
  calls: Map<string, TfModuleCall[]>;
  dirs: Set<string>;
}
const locators = new WeakMap<object, Locator>();

function locatorFor(index: TfResourceEntry[], modules: TfModuleCall[]): Locator {
  const cached = locators.get(index);
  if (cached && cached.modules === modules) return cached;
  const resources = new Map<string, TfResourceEntry[]>();
  const calls = new Map<string, TfModuleCall[]>();
  const dirs = new Set<string>();
  const add = <T>(map: Map<string, T[]>, key: string, value: T) => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  };
  for (const e of index) {
    const d = dirOf(e.file);
    dirs.add(d);
    add(resources, `${d}\0${e.address}`, e);
  }
  for (const c of modules) {
    const d = dirOf(c.file);
    dirs.add(d);
    add(calls, `${d}\0${c.name}`, c);
  }
  const built: Locator = { modules, resources, calls, dirs };
  locators.set(index, built);
  return built;
}

export type LocateResult =
  | { kind: "found"; entry: TfResourceEntry; calls: TfModuleCall[] }
  /** The address is not in the code at `path` any more (or never was). */
  | { kind: "not_found" }
  /** More than one place in the repo fits the address and path. */
  | { kind: "ambiguous" }
  /** A module in the chain has a source outside the repo (registry, git, a
   *  variable): the resource's code is not here to edit. */
  | { kind: "module_not_in_repo"; call: TfModuleCall };

/**
 * Where an inventory address lives: the root directory `path`, then the module
 * chain of the address — each `module "x"` call in the root and, through its
 * LOCAL source, in the module that call names — then the `type.name` of the
 * resource in the last directory. `path` is relative to Import's output
 * directory, which is somewhere under the repo, so a directory matches when it
 * IS `path` or ends in `/path`; an exact match is preferred over a suffix one,
 * and anything left that is not exactly one place is `ambiguous`.
 */
export function locateResource(
  address: string,
  path: string,
  index: TfResourceEntry[],
  modules: TfModuleCall[] = [],
): LocateResult {
  const split = splitAddress(address);
  if (!split) return { kind: "not_found" };
  const loc = locatorFor(index, modules);
  const all = [...loc.dirs];
  // Candidate roots, most specific first; the first set that holds the resource wins.
  const rootSets =
    path === "."
      ? [[""], all]
      : [all.filter((d) => d === path), all.filter((d) => d.endsWith(`/${path}`))];

  const found = new Map<TfResourceEntry, TfModuleCall[]>();
  let remote: TfModuleCall | null = null;
  for (const roots of rootSets) {
    if (found.size > 0) break;
    for (const root of roots) {
      let dir = root;
      const chain: TfModuleCall[] = [];
      let ok = true;
      for (const name of split.modules) {
        const hits = loc.calls.get(`${dir}\0${name}`) ?? [];
        const call = hits.length === 1 ? hits[0] : undefined;
        if (!call) {
          ok = false;
          break;
        }
        chain.push(call);
        if (!isLocalSource(call.source)) {
          remote ??= call;
          ok = false;
          break;
        }
        dir = posix.normalize(posix.join(dir, call.source)).replace(/^\.$/, "");
        if (dir === ".." || dir.startsWith("../")) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      for (const e of loc.resources.get(`${dir}\0${split.resource}`) ?? []) found.set(e, chain);
    }
  }
  if (found.size === 1) {
    const [[entry, calls]] = [...found.entries()] as [[TfResourceEntry, TfModuleCall[]]];
    return { kind: "found", entry, calls };
  }
  if (found.size > 1) return { kind: "ambiguous" };
  return remote ? { kind: "module_not_in_repo", call: remote } : { kind: "not_found" };
}

// --- mapping -----------------------------------------------------------------

/** The final `type.name` of a possibly module-qualified address. */
function bareAddress(address: string): string {
  const parts = address.split(".");
  // `module.x.aws_s3_bucket.logs` → `aws_s3_bucket.logs`; `aws_s3_bucket.logs` → same.
  return parts.length >= 2 ? parts.slice(-2).join(".") : address;
}

/** The index of resource blocks by each key a heuristic match reads, built once per index. */
interface HeuristicLookup {
  byAddress: Map<string, TfResourceEntry[]>;
  byTypeName: Map<string, TfResourceEntry[]>;
  /** every block holding the (lower-cased) literal, each once */
  byIdentifier: Map<string, Set<TfResourceEntry>>;
}

const heuristicLookups = new WeakMap<TfResourceEntry[], HeuristicLookup>();

function heuristicLookupFor(index: TfResourceEntry[]): HeuristicLookup {
  const cached = heuristicLookups.get(index);
  if (cached) return cached;
  const built: HeuristicLookup = {
    byAddress: new Map(),
    byTypeName: new Map(),
    byIdentifier: new Map(),
  };
  const push = (map: Map<string, TfResourceEntry[]>, key: string, e: TfResourceEntry) => {
    const list = map.get(key);
    if (list) list.push(e);
    else map.set(key, [e]);
  };
  for (const e of index) {
    push(built.byAddress, e.address, e);
    push(built.byTypeName, `${e.type}\0${e.name}`, e);
    for (const v of e.identifiers) {
      const set = built.byIdentifier.get(v);
      if (set) set.add(e);
      else built.byIdentifier.set(v, new Set([e]));
    }
  }
  heuristicLookups.set(index, built);
  return built;
}

/** The one entry of a list, or null when it holds none or several: a match is never a pick. */
function onlyEntry(hits: Iterable<TfResourceEntry>): TfResourceEntry | null {
  let found: TfResourceEntry | null = null;
  for (const e of hits) {
    if (found !== null) return null;
    found = e;
  }
  return found;
}

/**
 * The parts of an ARN or resource id that can name one resource. An ARN is
 * `arn:partition:service:region:account:resource`: the first five fields are the same for every
 * resource of a service in an account and region, so a block that happens to hold `"aws"`,
 * `"s3"`, a region or an account id says nothing about this resource. Only the resource part is
 * split further (on `:` and `/`). A value that is not an ARN is split whole.
 */
function arnNameSegments(arn: string): string[] {
  const fields = arn.split(":");
  const named = fields[0] === "arn" && fields.length >= 6 ? fields.slice(5).join(":") : arn;
  return named.split(/[:/]/).filter(Boolean);
}

/**
 * Correlate one external finding to a resource block, best key first. Returns the matched entry,
 * or null when the alert can't be tied to code. It feeds the fix target and the proof, so a key
 * must name ONE block: a key that fits several (an address in two directories, an id in two
 * blocks) is ambiguous and the alert stays unmapped, never the first of them.
 */
export function matchResource(
  finding: ExternalFinding,
  index: TfResourceEntry[],
  modules: TfModuleCall[] = [],
): TfResourceEntry | null {
  const r = finding.resource;
  if (!r) return null;
  const lookup = heuristicLookupFor(index);

  // 1a. A FULL address with the directory of its root (what the IaC inventory
  // gives): walk the module chain from that root rather than dropping the module
  // prefix, which would match a same-named resource in another module or root.
  if (r.address && r.path) {
    const located = locateResource(r.address, r.path, index, modules);
    if (located.kind === "found") return located.entry;
  }

  // 1. Explicit Terraform address.
  if (r.address) {
    const hits = lookup.byAddress.get(bareAddress(r.address)) ?? [];
    if (hits.length > 0) return onlyEntry(hits);
  }

  // 2. type + name.
  if (r.type && r.name) {
    const hits = lookup.byTypeName.get(`${r.type}\0${r.name}`) ?? [];
    if (hits.length > 0) return onlyEntry(hits);
  }

  // 3. type + a cloud id / ARN correlated against the block's identifier values.
  // ARN matching is SEGMENT-exact (split on `:` and `/`), never substring — an
  // unanchored `includes` would let an incidental literal like `"private"` in one
  // block claim `arn:aws:s3:::private-bucket` and pin the alert to the wrong
  // resource. The ARN's own partition, service, region and account are never
  // segments, nor is the finding's own region or account. Wrong-file mapping is worse
  // than honest `unmapped`, so the hits across every needle must be exactly one block.
  const generic = new Set([r.region, r.account].flatMap((v) => (v ? [v.toLowerCase()] : [])));
  const needles = new Set<string>();
  if (r.id) needles.add(r.id.toLowerCase());
  if (r.arn) for (const seg of arnNameSegments(r.arn.toLowerCase())) needles.add(seg);
  for (const g of generic) needles.delete(g);
  if (needles.size > 0) {
    const hits = new Set<TfResourceEntry>();
    for (const needle of needles) {
      for (const e of lookup.byIdentifier.get(needle) ?? []) {
        if (!r.type || e.type === r.type) hits.add(e);
      }
    }
    if (hits.size > 0) return onlyEntry(hits);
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
      for (const e of lookup.byIdentifier.get(tag) ?? []) hits.add(e);
    }
    return onlyEntry(hits);
  }

  return null;
}

/**
 * Why an alert couldn't be mapped to a resource in code, as a stable code a
 * consumer can branch on (the `reason` text is for people):
 *
 * - `no_resource_match` — nothing in the inventory (if one was given) or the HCL;
 * - `no_resource_identifier` — the alert names no resource at all;
 * - `unmanaged_left_out` / `unmanaged_excluded` / `unmanaged_not_imported` — the
 *   inventory knows the resource but Import wrote no configuration for it: no PR,
 *   import it first;
 * - `inventory_ambiguous` — two or more inventory entries fit the alert;
 * - `inventory_entry_incomplete` — the entry is Written but names no address or path;
 * - `inventory_address_not_in_code` — the inventory's address is not at its path any
 *   more (the code changed since Import ran), or is there more than once;
 * - `cloud_only_check` — the scanner's check is one no Terraform fixes (a user's MFA
 *   device, a key's age): reported, never a fix.
 *
 * A resource in a module whose code is not in the repo (registry, git, a variable)
 * is not unmapped: its concern is at the `module` call, whose inputs may expose the
 * setting (see `FindingFix`).
 */
type UnmappedCode =
  | "no_resource_match"
  | "no_resource_identifier"
  | "unmanaged_left_out"
  | "unmanaged_excluded"
  | "unmanaged_not_imported"
  | "inventory_ambiguous"
  | "inventory_entry_incomplete"
  | "inventory_address_not_in_code"
  | "cloud_only_check";

/** The longest remediation text kept from a feed. */
const MAX_REMEDIATION_CHARS = 2000;

/** Why an alert couldn't be mapped to a resource in code (for honest reporting). */
interface UnmappedFinding {
  rule_id: string;
  provider: string | null;
  resource: ExternalFinding["resource"] | null;
  code: UnmappedCode;
  reason: string;
  /** What the inventory said, when it was the reason. Text is markup-neutralised. */
  inventory?: {
    outcome: string | null;
    address: string | null;
    module_address: string | null;
    path: string | null;
  };
  /** The scanner's check, when the crosswalk had something to say about it. */
  check?: string;
}

/** How a mapped alert reached its resource. */
type MatchVia = "inventory_uid" | "inventory_import_id" | "heuristic";

/** Where a mapped alert's resource is: what the fix needs besides file:line. */
interface MatchedFinding {
  /** The id of the concern this alert became. */
  concern_id: string;
  via: MatchVia;
  /** The resource's address in its file (`type.name`). */
  address: string;
  /** The full address with its module chain, when the inventory named one. */
  full_address: string | null;
  module_address: string | null;
  /** The root directory the inventory named. */
  path: string | null;
  /** The `module` calls from the root to the resource's file. */
  module_calls: Array<{ file: string; line: number; address: string }>;
}

/**
 * What Import says about a finding's resource, as the report states it (`import_outcome`):
 * - `imported`: the inventory has the resource as written, so the fix is in code;
 * - `import_available`: the inventory knows the live resource but no Terraform manages it, and
 *   Import can take it on (it was listed and not taken on);
 * - `not_applicable`: Import cannot or will not import it (left out, excluded, or an outcome it
 *   does not write).
 * A finding the inventory did not join says none of these.
 */
export type CloudImportOutcome = "imported" | "import_available" | "not_applicable";

/** The Import outcome of an inventory entry Import wrote no configuration for. */
export function importOutcomeOf(outcome: string | null): CloudImportOutcome {
  // Only a resource that was listed and not taken on is one Import can take on. "Left Out" could
  // not be imported or generated, "Excluded" was left out on purpose, and an outcome that is
  // missing or not one Import writes today says nothing that licenses an offer.
  return outcome === "Not Imported" ? "import_available" : "not_applicable";
}

/**
 * The live-cloud facts the report carries for a concern: the scanner's finding uid, the resource's
 * canonical id and the Import outcome. A field is null unless it is the same for EVERY live finding
 * the concern answers: a concern that merges several resources keeps the identity of its
 * `concern_key`, and never picks one of their uids.
 */
export interface CloudRef {
  uid: string | null;
  resource_uid: string | null;
  import_outcome: CloudImportOutcome | null;
}

/** A live finding on a resource no Terraform manages: reported with no file or concern, only a place
 *  to start an import from. Text fields are markup-neutralised. */
export interface UnmanagedFinding {
  /** `<provider>-<check>`, the token a mapped finding's rule carries after `reviewer:`. */
  rule: string;
  severity: Severity;
  title: string;
  uid: string | null;
  resource_uid: string | null;
  import_outcome: CloudImportOutcome;
}

/**
 * The most findings of one feed that are mapped. A feed is third-party output the pull request
 * can supply, and every finding costs a match, a concern and a row: past this the rest are
 * counted, not mapped (`findingsSkipped`).
 */
export const MAX_EXTERNAL_FINDINGS = 20_000;

export interface MappedExternalFindings {
  /** how many findings of the feed were past `MAX_EXTERNAL_FINDINGS` and not mapped */
  findingsSkipped: number;
  concerns: Concern[];
  /** The live-cloud facts of each concern that has any, by `concern_id`. */
  cloudRefs: Map<string, CloudRef>;
  /** Findings on resources the inventory knows and no Terraform manages. */
  unmanagedFindings: UnmanagedFinding[];
  unmapped: UnmappedFinding[];
  matches: MatchedFinding[];
  /** What to do about each mapped concern, and what proves it. By `concern_id`. */
  fixes: FindingFix[];
  /** What the verifier reads to prove each fix, by `concern_id`: the repo's own
   *  file and address, unchanged. The engine's record, never shown to the agent. */
  proofs: Map<string, ExternalFixProof>;
}

export interface MapExternalOptions {
  /** Import's OCSF inventory. Absent: the HCL heuristic alone, as before. */
  inventory?: IacInventory;
  /** The repo's `module` calls, for resolving an inventory address through modules. */
  modules?: TfModuleCall[];
}

const UNMANAGED_CODES = {
  "Left Out": "unmanaged_left_out",
  Excluded: "unmanaged_excluded",
  "Not Imported": "unmanaged_not_imported",
} as const;

const UNMANAGED_TEXT = {
  "Left Out": "Import could not import or generate it",
  Excluded: "the selection, or its owner, excluded it from the import",
  "Not Imported": "it was listed but not taken on",
} as const;

// a Map, not an object: the key is a word from the feed, and `constructor` or `__proto__` on a
// plain object is a function or a prototype, not a severity
const SEVERITY_WORDS: ReadonlyMap<string, Severity> = new Map<string, Severity>([
  ["critical", "critical"],
  ["high", "high"],
  ["medium", "medium"],
  ["moderate", "medium"],
  ["low", "low"],
  ["info", "info"],
  ["informational", "info"],
  ["none", "info"],
]);

/** Normalise an external severity string (word or numeric CVSS) to our scale. */
export function normalizeExternalSeverity(raw: string | undefined): Severity {
  if (!raw) return "medium";
  const word = SEVERITY_WORDS.get(raw.trim().toLowerCase());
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
export function ruleToken(finding: ExternalFinding): string {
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
  allFindings: ReadonlyArray<ExternalFinding>,
  index: TfResourceEntry[],
  options: MapExternalOptions = {},
): MappedExternalFindings {
  const findings = allFindings.slice(0, MAX_EXTERNAL_FINDINGS);
  const unmapped: UnmappedFinding[] = [];
  const unmanagedFindings: UnmanagedFinding[] = [];
  const modules = options.modules ?? [];
  // every finding that found its place, before its fix is decided: where an
  // instance-wide fix goes depends on which OTHER findings landed in the module
  const resolved: Array<{
    finding: ExternalFinding;
    candidate: FixCandidate;
    via: MatchVia;
    located: Extract<LocateResult, { kind: "found" }> | null;
    inventoryAddress: InventoryEntry | null;
  }> = [];
  for (const finding of findings) {
    const base = {
      rule_id: finding.rule_id,
      provider: finding.provider ?? null,
      resource: finding.resource ?? null,
    };
    let match: TfResourceEntry | null = null;
    let via: MatchVia = "heuristic";
    let located: Extract<LocateResult, { kind: "found" }> | null = null;
    let inventoryAddress: InventoryEntry | null = null;
    // a resource in a module whose code is not in the repo: the finding is at the call
    let external: TfModuleCall | null = null;

    // A check no Terraform fixes is reported as it is, before anything is joined:
    // wherever its resource is, there is no code to change.
    const known = crosswalkFor(finding.rule_id);
    if (known?.status === "cloud_only") {
      unmapped.push({
        ...base,
        code: "cloud_only_check",
        check: known.check,
        reason: `no Terraform fixes this check: ${known.note ?? "it is a runtime or console fact"} — reported, no pull request`,
      });
      continue;
    }

    // The join: the cloud resource id against Import's inventory, which names the
    // exact address and root. A hit decides the finding — it is never second-guessed
    // by the heuristic, which could pin a resource Import wrote elsewhere.
    const joined =
      options.inventory && finding.resource
        ? joinResource(finding.resource, finding.provider, options.inventory)
        : ({ kind: "none" } as const);
    if (joined.kind === "ambiguous") {
      unmapped.push({
        ...base,
        code: "inventory_ambiguous",
        reason: `${joined.candidates} entries of the IaC inventory fit this alert's cloud resource, so it is not pinned to either`,
      });
      continue;
    }
    if (joined.kind === "unmanaged") {
      const outcome = joined.entry.outcome ?? "Not Imported";
      unmanagedFindings.push({
        rule: ruleToken(finding),
        severity: normalizeExternalSeverity(finding.severity),
        title:
          neutralizeCappedOptional(finding.title) ??
          neutralizeCappedOptional(finding.message) ??
          finding.rule_id,
        uid: finding.uid ?? null,
        resource_uid: finding.resource?.uid ?? finding.resource?.arn ?? null,
        import_outcome: importOutcomeOf(joined.entry.outcome),
      });
      unmapped.push({
        ...base,
        code: UNMANAGED_CODES[outcome as keyof typeof UNMANAGED_CODES] ?? "unmanaged_not_imported",
        reason: `no Terraform manages this resource: Import did not write its configuration (${outcome}: ${UNMANAGED_TEXT[outcome as keyof typeof UNMANAGED_TEXT] ?? "it was not taken on"}) — import it first`,
        inventory: inventoryDetail(joined.entry),
      });
      continue;
    }
    if (joined.kind === "matched") {
      const entry = joined.entry;
      if (!entry.address || !entry.path) {
        unmapped.push({
          ...base,
          code: "inventory_entry_incomplete",
          reason:
            "the IaC inventory has this resource as written but names no address or path for it",
          inventory: inventoryDetail(entry),
        });
        continue;
      }
      const result = locateResource(entry.address, entry.path, index, modules);
      if (result.kind === "module_not_in_repo") {
        external = result.call;
        inventoryAddress = entry;
        via = joined.via;
      } else if (result.kind !== "found") {
        unmapped.push({
          ...base,
          code: "inventory_address_not_in_code",
          reason:
            result.kind === "ambiguous"
              ? "more than one place in the repo fits the inventory's address and path"
              : "the inventory's address is not in the code at its path any more — the code changed since Import ran, or the inventory is from another checkout",
          inventory: inventoryDetail(entry),
        });
        continue;
      } else {
        match = result.entry;
        located = result;
        via = joined.via;
        inventoryAddress = entry;
      }
    } else {
      match = matchResource(finding, index, modules);
    }
    if (!match && !external) {
      unmapped.push({
        ...base,
        code: finding.resource ? "no_resource_match" : "no_resource_identifier",
        reason: finding.resource
          ? "no Terraform resource in the repo matched this alert's cloud resource"
          : "the alert carries no resource identifier to map",
      });
      continue;
    }
    const resource = finding.resource;
    const at = match ?? {
      address: `module.${external?.name ?? ""}`,
      file: external?.file ?? "",
      line: external?.line ?? 1,
    };
    resolved.push({
      finding,
      via,
      located,
      inventoryAddress,
      candidate: {
        check: finding.rule_id,
        title: finding.title ?? finding.message ?? finding.rule_id,
        resourceUid: resource?.uid ?? resource?.arn ?? resource?.id ?? null,
        region: resource?.region ?? null,
        fullAddress: inventoryAddress?.address ?? null,
        file: at.file,
        line: at.line,
        address: match ? match.address : `module.${external?.name ?? ""}`,
        chain: external ? [...(located?.calls ?? []), external] : (located?.calls ?? []),
        external: external !== null,
      },
    });
  }

  const decisions = planFixes(
    resolved.map((r) => r.candidate),
    modules,
  );
  const concerns: Concern[] = [];
  const matches: MatchedFinding[] = [];
  const fixes = new Map<string, FindingFix>();
  const proofs = new Map<string, ExternalFixProof>();
  const refAcc = new Map<
    string,
    {
      count: number;
      uids: Set<string>;
      withUid: number;
      resources: Set<string>;
      withResource: number;
      imported: number;
    }
  >();
  resolved.forEach(({ finding, via, located, inventoryAddress, candidate }, i) => {
    const decision = decisions[i] as (typeof decisions)[number];
    // LLM01: `title` / `message` / `remediation` are free text from a
    // third-party feed — the least-obvious attacker-influenced channel into the
    // agent's context, and from there into PR bodies, review comments and
    // SARIF, all of which render Markdown and some HTML. Neutralise the markup
    // where the text ENTERS our data model, so every downstream surface is
    // covered once instead of each having to remember. See mcp/untrustedContent.ts.
    const evidence =
      neutralizeCappedOptional(finding.title) ??
      neutralizeCappedOptional(finding.message) ??
      finding.rule_id;
    const concern = buildConcern({
      source: "reviewer",
      rule: ruleToken(finding),
      // where the fix is made: the resource block, or the module call that
      // carries the input (see planFixes)
      file: decision.edit.file,
      line: decision.edit.line,
      severity: normalizeExternalSeverity(finding.severity),
      category: "security",
      evidence,
      remediation_hint: neutralizeCappedOptional(finding.remediation, MAX_REMEDIATION_CHARS),
    });
    const acc = refAcc.get(concern.id) ?? {
      count: 0,
      uids: new Set<string>(),
      withUid: 0,
      resources: new Set<string>(),
      withResource: 0,
      imported: 0,
    };
    acc.count += 1;
    if (finding.uid) {
      acc.uids.add(finding.uid);
      acc.withUid += 1;
    }
    const resourceId = finding.resource?.uid ?? finding.resource?.arn;
    if (resourceId) {
      acc.resources.add(resourceId);
      acc.withResource += 1;
    }
    if (inventoryAddress !== null) acc.imported += 1;
    refAcc.set(concern.id, acc);
    const merged = fixes.get(concern.id);
    if (merged) {
      // the same fix reached through another finding: name it too, up to a cap
      for (const live of decision.live) {
        if (merged.live.length < MAX_LIVE_PER_FIX) merged.live.push(live);
        else merged.live_omitted += 1;
      }
    } else {
      concerns.push(concern);
      fixes.set(concern.id, { concern_id: concern.id, ...decision });
      proofs.set(concern.id, {
        kind: decision.proof.kind,
        rules: decision.proof.static_rules,
        file: decision.proof.static_file,
        address: decision.proof.kind === "plan_and_static_rule" ? candidate.address : null,
      });
    }
    const chain = located?.calls ?? [];
    matches.push({
      concern_id: concern.id,
      via,
      address: candidate.external ? decision.edit.address : neutralizeCapped(candidate.address),
      full_address: neutralizeCappedOptional(inventoryAddress?.address),
      module_address: neutralizeCappedOptional(inventoryAddress?.moduleAddress),
      path: neutralizeCappedOptional(inventoryAddress?.path),
      module_calls: chain.map((c) => ({
        file: neutralizeCapped(c.file),
        line: c.line,
        address: `module.${neutralizeCapped(c.name, 128)}`,
      })),
    });
  });
  const cloudRefs = new Map<string, CloudRef>();
  for (const [id, a] of refAcc) {
    const only = (set: Set<string>, seen: number) =>
      seen === a.count && set.size === 1 ? ([...set][0] ?? null) : null;
    const ref: CloudRef = {
      uid: only(a.uids, a.withUid),
      resource_uid: only(a.resources, a.withResource),
      import_outcome: a.imported === a.count ? "imported" : null,
    };
    if (ref.uid !== null || ref.resource_uid !== null || ref.import_outcome !== null) {
      cloudRefs.set(id, ref);
    }
  }
  return {
    findingsSkipped: allFindings.length - findings.length,
    concerns,
    cloudRefs,
    unmanagedFindings,
    unmapped,
    matches,
    fixes: [...fixes.values()].map(presentFix),
    proofs,
  };
}

/** What the inventory said about an entry, for an unmapped alert's report. */
function inventoryDetail(entry: InventoryEntry): NonNullable<UnmappedFinding["inventory"]> {
  return {
    outcome: entry.outcome,
    address: neutralizeCappedOptional(entry.address),
    module_address: neutralizeCappedOptional(entry.moduleAddress),
    path: neutralizeCappedOptional(entry.path),
  };
}
