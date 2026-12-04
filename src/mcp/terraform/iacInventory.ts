import { posix } from "node:path";
import { type } from "arktype";
import type { ExternalFinding } from "#app/mcp/terraform/cspm";

/**
 * The IaC inventory join (finding-to-fix phase 1).
 *
 * Import (arkwarden-import) writes an OCSF inventory — `export --format ocsf`,
 * schema `arkwarden-import/ocsf-inventory/v1` — with one Cloud Resources Inventory
 * Info event per resource and, in the `iac_source` profile, WHERE the code that
 * manages the resource is: its full Terraform address, the module call it sits
 * in, the root's directory and what the import did with it. A CSPM finding says
 * which LIVE resource is wrong; joining the two on the cloud resource id names
 * the exact address and file, instead of hoping the id is written literally in
 * the HCL (Import writes names through variables, locals and module inputs, so
 * it almost never is).
 *
 * Both files are read in the customer's CI; nothing here touches a cloud, a
 * network or the filesystem. The inventory is UNTRUSTED input like the findings
 * feed: it is validated, size-bounded and compared as data. Its values are
 * never executed, never used as a path to read, and reach any output only as
 * markup-neutralised fields.
 *
 * Pure: the tool wrapper reads the bytes and supplies the parsed JSON.
 */

/** Hard bounds on an inventory: a hostile or runaway file degrades to a named skip. */
export const MAX_INVENTORY_RESOURCES = 1_000_000;
const MAX_ID_LENGTH = 2048;
const MAX_ADDRESS_LENGTH = 4096;
const MAX_PATH_LENGTH = 1024;

export const INVENTORY_SCHEMA = "arkwarden-import/ocsf-inventory/v1";
/** OCSF class Cloud Resources Inventory Info. */
const INVENTORY_CLASS_UID = 5023;

/** What the import did with a resource (the iac source's `outcome`). */
type ImportOutcome = "Written" | "Left Out" | "Excluded" | "Not Imported";
const OUTCOMES: readonly ImportOutcome[] = ["Written", "Left Out", "Excluded", "Not Imported"];

const InventoryIac = type({
  "outcome?": "string",
  "address?": "string",
  "module_address?": "string",
  "path?": "string",
  "commit_sha?": "string",
});

const InventoryResource = type({
  "type?": "string",
  uid: "string",
  "uid_alt?": "string",
  "name?": "string",
  "region?": "string",
  "iac?": InventoryIac,
});

const InventoryEvent = type({
  "class_uid?": "number",
  "cloud?": type({
    "provider?": "string",
    "account?": type({ "uid?": "string" }),
    "region?": "string",
  }),
  resources: InventoryResource.array(),
});

const InventoryFile = type({
  schema: "string",
  "redaction?": type({ "ids_hashed?": "boolean", "addresses_dropped?": "boolean" }),
  events: "unknown[]",
});

/** One resource of the inventory, reduced to what the join reads. */
export interface InventoryEntry {
  /** `AWS` | `Azure` | `GCP`, as OCSF's `cloud.provider` has it. */
  provider: string | null;
  account: string | null;
  region: string | null;
  /** The Terraform type (`aws_s3_bucket`). */
  type: string | null;
  /** The canonical cloud id (ARN, ARM id, Google full name) where Import knew it,
   *  else the import id. */
  uid: string;
  /** The import id when `uid` is the canonical id. */
  uidAlt: string | null;
  outcome: ImportOutcome | null;
  /** Full Terraform address, e.g. `module.db.aws_db_instance.main`. */
  address: string | null;
  moduleAddress: string | null;
  /** Directory of the resource's root, relative to Import's output directory. */
  path: string | null;
}

export interface IacInventory {
  entries: InventoryEntry[];
  /** `uid` (case-folded for ARM ids) → entries. */
  byUid: Map<string, InventoryEntry[]>;
  /** The import id (`uid_alt`, else `uid`) → AWS entries. */
  byImportId: Map<string, InventoryEntry[]>;
  summary: {
    events: number;
    resources: number;
    /** events that did not match the shape and were skipped. */
    malformed: number;
  };
}

export type InventoryParse =
  | { ok: true; inventory: IacInventory }
  | { ok: false; code: InventoryRejectCode; reason: string };

export type InventoryRejectCode =
  | "iac_inventory_invalid"
  | "iac_inventory_ids_hashed"
  | "iac_inventory_addresses_dropped"
  | "iac_inventory_too_large";

function clean(value: string | undefined, max: number): string | null {
  if (value === undefined) return null;
  const v = value.trim();
  return v === "" || v.length > max ? null : v;
}

/** A repo-relative directory Import named: no absolute path, no `..`, no backslash
 *  games. It is only ever compared with the repo's own directories, never read. */
function cleanPath(value: string | undefined): string | null {
  const v = clean(value, MAX_PATH_LENGTH);
  if (v === null) return null;
  const normal = posix.normalize(v.replace(/\\/g, "/")).replace(/\/+$/, "");
  if (normal.startsWith("/") || normal === ".." || normal.startsWith("../")) return null;
  return normal === "" ? "." : normal;
}

/**
 * The key two ids are compared on. ARM resource ids are case-insensitive (Azure
 * reports the same id as `resourceGroups` and `resourcegroups`), so they are
 * folded; an ARN or a Google name is case-sensitive and compared exactly.
 */
export function joinKey(id: string): string | null {
  // Bounded BEFORE any scan: a finding's uid / arn is attacker-influenced and
  // uncapped, and an over-long id is no resource id (inventory ids are capped
  // the same). It gets no key, so the finding falls to the heuristic.
  if (id.length > MAX_ID_LENGTH) return null;
  const trimmed = id.trim();
  // A linear scan, not `replace(/\/+$/, "")`: that regex is quadratic on a run
  // of slashes that does not end the string.
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47) end--;
  const t = trimmed.slice(0, end);
  return /^\/(subscriptions|providers)\//i.test(t) ? t.toLowerCase() : t;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * Validate the parsed JSON of an inventory file and index it for the join.
 *
 * The top level is strict (right schema tag, an `events` array, not hashed, not
 * stripped of addresses); an individual event that does not match is counted
 * and skipped, so one bad row cannot lose the rest.
 */
export function parseIacInventory(parsed: unknown): InventoryParse {
  const file = InventoryFile(parsed);
  if (file instanceof type.errors) {
    return {
      ok: false,
      code: "iac_inventory_invalid",
      reason: `not an OCSF inventory from Import (expected {"schema": "${INVENTORY_SCHEMA}", "events": [...]}): ${file.summary}`,
    };
  }
  if (file.schema !== INVENTORY_SCHEMA) {
    return {
      ok: false,
      code: "iac_inventory_invalid",
      reason: `unsupported inventory schema (expected ${INVENTORY_SCHEMA})`,
    };
  }
  if (file.redaction?.ids_hashed === true) {
    return {
      ok: false,
      code: "iac_inventory_ids_hashed",
      reason:
        "the inventory was exported with --hash-ids, so its resource ids cannot be compared with the scanner's — export it again without --hash-ids",
    };
  }
  if (file.redaction?.addresses_dropped === true) {
    return {
      ok: false,
      code: "iac_inventory_addresses_dropped",
      reason:
        "the inventory was exported with --drop-addresses, so it names no address or path — export it again without --drop-addresses",
    };
  }
  if (file.events.length > MAX_INVENTORY_RESOURCES) {
    return {
      ok: false,
      code: "iac_inventory_too_large",
      reason: `the inventory has ${file.events.length} events, over the ${MAX_INVENTORY_RESOURCES} cap`,
    };
  }

  const entries: InventoryEntry[] = [];
  const byUid = new Map<string, InventoryEntry[]>();
  const byImportId = new Map<string, InventoryEntry[]>();
  const seen = new Set<string>();
  let malformed = 0;
  let resourceCount = 0;

  for (const raw of file.events) {
    const event = InventoryEvent(raw);
    if (event instanceof type.errors) {
      malformed++;
      continue;
    }
    if (event.class_uid !== undefined && event.class_uid !== INVENTORY_CLASS_UID) {
      malformed++;
      continue;
    }
    // The cap counts resources, not events: one event can carry millions.
    resourceCount += event.resources.length;
    if (resourceCount > MAX_INVENTORY_RESOURCES) {
      return {
        ok: false,
        code: "iac_inventory_too_large",
        reason: `the inventory has more than ${MAX_INVENTORY_RESOURCES} resources, over the cap`,
      };
    }
    for (const r of event.resources) {
      const uid = clean(r.uid, MAX_ID_LENGTH);
      if (uid === null) {
        malformed++;
        continue;
      }
      const outcome = OUTCOMES.find((o) => o === r.iac?.outcome) ?? null;
      const entry: InventoryEntry = {
        provider: clean(event.cloud?.provider, 16),
        account: clean(event.cloud?.account?.uid, MAX_ID_LENGTH),
        region: clean(r.region ?? event.cloud?.region, 64),
        type: clean(r.type, 128),
        uid,
        uidAlt: clean(r.uid_alt, MAX_ID_LENGTH),
        outcome,
        address: clean(r.iac?.address, MAX_ADDRESS_LENGTH),
        moduleAddress: clean(r.iac?.module_address, MAX_ADDRESS_LENGTH),
        path: cleanPath(r.iac?.path),
      };
      // The same resource listed twice (an event repeated across scopes) is one
      // entry, not an ambiguity.
      const identity = [
        entry.provider,
        entry.account,
        entry.uid,
        entry.uidAlt,
        entry.outcome,
        entry.address,
        entry.path,
      ].join("\0");
      if (seen.has(identity)) continue;
      seen.add(identity);
      entries.push(entry);
      const key = joinKey(entry.uid);
      if (key !== null) push(byUid, key, entry);
      if (entry.provider === "AWS") push(byImportId, entry.uidAlt ?? entry.uid, entry);
    }
  }
  if (entries.length === 0 && malformed > 0) {
    return {
      ok: false,
      code: "iac_inventory_invalid",
      reason: `none of the ${file.events.length} events is a Cloud Resources Inventory Info event with a resource`,
    };
  }
  return {
    ok: true,
    inventory: {
      entries,
      byUid,
      byImportId,
      summary: { events: file.events.length, resources: entries.length, malformed },
    },
  };
}

// --- the join ------------------------------------------------------------------

type JoinVia = "inventory_uid" | "inventory_import_id";

export type JoinResult =
  | { kind: "matched"; entry: InventoryEntry; via: JoinVia }
  /** Import left the resource out, excluded it or did not take it on. */
  | { kind: "unmanaged"; entry: InventoryEntry; via: JoinVia }
  | { kind: "ambiguous"; via: JoinVia; candidates: number }
  /** No inventory entry: the caller falls back to the HCL heuristic. */
  | { kind: "none" };

/** Lower-case alphanumerics of a cloud or Terraform type, without the provider prefix. */
function typeStem(t: string): string {
  return t
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(/^(aws|azurerm|azapi|google)/, "");
}

/**
 * Whether a scanner's cloud type (`AwsS3Bucket`, `AwsEc2SecurityGroup`) can be
 * the Terraform type of an inventory entry (`aws_s3_bucket`, `aws_security_group`).
 * Equal stems, or one ending in the other (the scanner adds a service prefix):
 * `ec2securitygroup` ends in `securitygroup`. A type the scanner did not name is
 * not compatible — the name join needs it to tell a bucket from a topic of the
 * same name.
 */
export function typesCompatible(cloudType: string | undefined, tfType: string | null): boolean {
  if (!cloudType || !tfType) return false;
  const a = typeStem(tfType);
  const b = typeStem(cloudType);
  if (a.length < 4 || b.length < 4) return false;
  return a === b || b.endsWith(a) || a.endsWith(b);
}

function resolve(
  hits: InventoryEntry[],
  via: JoinVia,
): Exclude<JoinResult, { kind: "none" }> | null {
  if (hits.length === 0) return null;
  const [first] = hits;
  if (hits.length > 1 || first === undefined) {
    return { kind: "ambiguous", via, candidates: hits.length };
  }
  return first.outcome === "Written"
    ? { kind: "matched", entry: first, via }
    : { kind: "unmanaged", entry: first, via };
}

/**
 * Join one finding's resource to the inventory, in the design's order, stopping
 * at the first hit:
 *
 * 1. the scanner's resource uid = the inventory's `uid` (the canonical cloud id),
 *    ARM ids compared case-insensitively;
 * 2. AWS only, until every lister emits ARNs: the scanner's resource NAME = the
 *    inventory's import id (`uid_alt`, else `uid`), with the same account, the
 *    same region and a compatible type. A name is not unique across types,
 *    accounts and regions, so two or more hits are `ambiguous`, never a pick.
 *
 * `none` hands the finding back to the HCL heuristic.
 */
export function joinResource(
  resource: NonNullable<ExternalFinding["resource"]>,
  provider: string | undefined,
  inventory: IacInventory,
): JoinResult {
  for (const candidate of [resource.uid, resource.arn]) {
    if (!candidate) continue;
    const key = joinKey(candidate);
    if (key === null) continue;
    const hit = resolve(inventory.byUid.get(key) ?? [], "inventory_uid");
    if (hit) return hit;
  }

  const name = resource.id?.trim();
  const isAws =
    provider?.toLowerCase() === "aws" ||
    resource.uid?.startsWith("arn:") === true ||
    resource.arn?.startsWith("arn:") === true;
  if (name && isAws) {
    const hits = (inventory.byImportId.get(name) ?? []).filter(
      (e) =>
        typesCompatible(resource.cloud_type, e.type) &&
        (!resource.account || !e.account || resource.account === e.account) &&
        (!resource.region || !e.region || resource.region === e.region),
    );
    const hit = resolve(hits, "inventory_import_id");
    if (hit) return hit;
  }
  return { kind: "none" };
}

// --- addresses -------------------------------------------------------------------

/** The names of a Terraform address, each without its `[key]`. Dots inside brackets
 *  or quotes do not split: `module.a["x.y"].aws_s3_bucket.b[0]` → a-chain of 4 names. */
function addressNames(address: string): string[] | null {
  const names: string[] = [];
  let current = "";
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (const ch of address) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"' && depth > 0) quoted = true;
    else if (ch === "[") depth++;
    else if (ch === "]") {
      if (depth === 0) return null;
      depth--;
    } else if (depth > 0) continue;
    else if (ch === ".") {
      names.push(current);
      current = "";
    } else current += ch;
  }
  if (quoted || depth !== 0) return null;
  names.push(current);
  return names.some((n) => n === "") ? null : names;
}

export interface SplitAddress {
  /** The module calls from the root, outermost first (`module.a["x"].module.b` → `a`, `b`). */
  modules: string[];
  /** `type.name` of the resource, without any instance key. */
  resource: string;
}

/** Split a managed resource's full address; null for anything else (a data source, junk). */
export function splitAddress(address: string): SplitAddress | null {
  const names = addressNames(address);
  if (!names) return null;
  const modules: string[] = [];
  let i = 0;
  while (names[i] === "module") {
    const name = names[i + 1];
    if (name === undefined) return null;
    modules.push(name);
    i += 2;
  }
  const rest = names.slice(i);
  if (rest.length !== 2 || rest[0] === "data") return null;
  return { modules, resource: rest.join(".") };
}
