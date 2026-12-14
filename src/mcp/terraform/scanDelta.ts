/**
 * The scan delta: which findings a pull request introduced, which it resolved,
 * and which it left as it found them.
 *
 * The base and the head are scanned with the same scanners and configuration,
 * and the two concern sets are matched here. Matching never uses the line: an
 * edit above a finding shifts it without changing it. The identity is the
 * producing tool, the rule, the module directory and the enclosing resource
 * address — so a resource moved to another file of the same module is the same
 * finding, and two buckets in one file that both break a rule are two findings.
 * A concern in another named block (`terraform`, `provider "aws"`, `variable
 * "x"` …) keys on that block, so moving it to `versions.tf` or `variables.tf`
 * is not new either. A concern outside any block (a file-level fmt finding)
 * keys on its file, as the lineage key does.
 *
 * `moved {}` blocks in the head map a base address onto its new name before
 * matching, so a declared rename is not read as a new finding — including a
 * move into or out of a local module, which changes the directory the finding
 * is reported in. An undeclared rename cannot be told apart from a new resource
 * with certainty; when a finding's resource appeared while one with the same
 * rule vanished — renamed within the module, or moved under the same name to
 * another directory — the new one is labelled possibly pre-existing rather
 * than guessed either way.
 *
 * Instances are counted, not collapsed: when one resource carries the same rule
 * twice (two open `ingress` blocks) and the PR adds a third, one is introduced.
 *
 * Pure: file access goes through the readers the caller passes in.
 */
import { posix } from "node:path";
import { blockAddress, parseBlocks, topLevelAssignments } from "#app/mcp/terraform/hcl";
import type { ReadRepoFile } from "#app/mcp/terraform/lineage";
import { resourceAddressAt } from "#app/mcp/terraform/suppressions";
import { compareText } from "#app/mcp/terraform/text";
import { bareRuleOf, type Concern } from "#app/mcp/terraform/types";

export interface DeltaFinding {
  concern: Concern;
  /** the enclosing resource address, after `moved {}` mapping on the base side. */
  address: string | null;
  /** outside a resource: the enclosing named block (`provider.aws`, `terraform`). */
  block?: string;
  /** an introduced finding whose resource may be an undeclared rename. */
  possiblyPreexisting?: true;
  /** with `possiblyPreexisting`: the vanished resource it pairs with on the base. */
  renamedFrom?: { address: string; file: string };
}

export interface ScanDelta {
  introduced: DeltaFinding[];
  resolved: DeltaFinding[];
  unchanged: DeltaFinding[];
}

export interface MovedBlock {
  from: string;
  to: string;
  /** `from` lives in this module call of the declaring module (`module.<name>.…`). */
  fromModule?: string;
  /** `to` lives in this module call of the declaring module. */
  toModule?: string;
}

/**
 * The resource-level `moved {}` blocks in one file, with instance keys dropped:
 * a `count` → `for_each` migration moves `a[0]` to `a["x"]`, which is the same
 * resource to a finding. A side inside one module call (`module.data.aws_s3_bucket.raw`)
 * keeps the call's name, so a move into or out of a local module can be followed.
 * Whole-module moves are left out — a finding is located in the module's own
 * source, which a `module.a` → `module.b` rename does not touch.
 */
export function parseMovedBlocks(hcl: string): MovedBlock[] {
  const out: MovedBlock[] = [];
  for (const block of parseBlocks(hcl, ["moved"])) {
    const attrs = new Map(topLevelAssignments(block.body).map((a) => [a.name, a.value]));
    const from = resourceOf(attrs.get("from"));
    const to = resourceOf(attrs.get("to"));
    if (!from || !to || (from.address === to.address && from.module === to.module)) continue;
    out.push({
      from: from.address,
      to: to.address,
      ...(from.module ? { fromModule: from.module } : {}),
      ...(to.module ? { toModule: to.module } : {}),
    });
  }
  return out;
}

function resourceOf(ref: string | undefined): { address: string; module?: string } | null {
  if (!ref) return null;
  const bare = ref.replace(/\[[^\]]*\]/g, "");
  const m = /^(?:module\.([A-Za-z_][\w-]*)\.)?((?:data\.)?[A-Za-z_][\w-]*\.[A-Za-z_][\w-]*)$/.exec(
    bare,
  );
  // `module.a` alone is a whole-module move, not a resource named "a"
  if (!m?.[2] || m[2].startsWith("module.")) return null;
  return m[1] ? { address: m[2], module: m[1] } : { address: m[2] };
}

/**
 * The local module calls in one file, by name: `module "data" { source = "./modules/data" }`
 * → `data` → `./modules/data`. Registry and git sources are left out — their code
 * is not in the repository, so no finding is reported inside them.
 */
export function localModuleSources(hcl: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const block of parseBlocks(hcl, ["module"])) {
    const name = block.labels[0];
    const source = topLevelAssignments(block.body).find((a) => a.name === "source")?.value;
    const path = source && /^"(\.\.?\/[^"]*)"$/.exec(source.trim())?.[1];
    if (name && path) out.set(name, path);
  }
  return out;
}

/**
 * The provider a tflint `terraform_required_providers` finding is about. tflint
 * places it on one of the resources that use the provider, and not the same one
 * from run to run, so the provider — not the location — is its identity.
 */
function unconstrainedProvider(c: Concern): string | null {
  if (c.source !== "tflint" || bareRuleOf(c.source, c.rule_id) !== "terraform_required_providers")
    return null;
  return /provider "([^"]+)"/.exec(c.evidence)?.[1] ?? null;
}

/** Named blocks a finding outside a resource is keyed on. */
const IDENTIFIED_BLOCKS = ["terraform", "provider", "variable", "output", "module", "locals"];

/** The enclosing named block at `line`: `provider.aws`, `variable.region`, `terraform`. */
function blockAt(content: string, line: number | null): string | null {
  if (line === null) return null;
  for (const block of parseBlocks(content, IDENTIFIED_BLOCKS)) {
    if (line < block.line || line > block.endLine) continue;
    return block.labels[0] ? `${block.keyword}.${block.labels[0]}` : block.keyword;
  }
  return null;
}

export interface ScanDeltaInput {
  /** the base scan's ACTIVE concerns (suppressed ones left out). */
  base: Concern[];
  /** the head scan's ACTIVE concerns. */
  head: Concern[];
  readBase: ReadRepoFile;
  readHead: ReadRepoFile;
  /** the head's `moved {}` blocks by module directory (`""` for the root). */
  moved?: ReadonlyMap<string, readonly MovedBlock[]>;
  /** the head's local module calls in a module directory, name → relative
   *  source (`localModuleSources`); lets a move into a module be followed. */
  moduleSources?: (dir: string) => ReadonlyMap<string, string>;
  /** every resource address declared in a head module directory; used to tell a
   *  vanished resource from a fixed one. Absent = the rename check is skipped. */
  headAddresses?: (dir: string) => ReadonlySet<string>;
  /** every resource address declared in a base module directory; a resource
   *  already there is not the new end of a rename. Absent = not checked. */
  baseAddresses?: (dir: string) => ReadonlySet<string>;
}

const dirOf = (file: string): string => {
  const d = posix.dirname(file.replace(/\\/g, "/"));
  return d === "." ? "" : d;
};

const ruleKey = (c: Concern): string => `${c.source}|${bareRuleOf(c.source, c.rule_id)}`;

const keyOf = (c: Concern, dir: string, address: string | null, block?: string): string =>
  `${ruleKey(c)}|${dir}|${address ?? block ?? `file:${c.location.file}`}`;

/**
 * The identity the delta matches a finding on, as it stands in the head. Stable
 * across pushes that leave the finding in place, so a review comment can carry
 * it and a later review can tell whether that finding is still introduced.
 */
export function findingKey(f: DeltaFinding): string {
  return keyOf(f.concern, dirOf(f.concern.location.file), f.address, f.block);
}

/** Where a finding sits for matching: its module directory and enclosing block. */
interface Place {
  dir: string;
  address: string | null;
  block?: string;
}

export function computeScanDelta(input: ScanDeltaInput): ScanDelta {
  const locate = (read: ReadRepoFile) => {
    const files = new Map<string, string | null>();
    return (c: Concern): Place => {
      let content = files.get(c.location.file);
      if (content === undefined) {
        content = read(c.location.file);
        files.set(c.location.file, content);
      }
      const dir = dirOf(c.location.file);
      const provider = unconstrainedProvider(c);
      if (provider) return { dir, address: null, block: `required_providers.${provider}` };
      if (content === null) return { dir, address: null };
      const address = resourceAddressAt(content, c.location.line);
      if (address !== null) return { dir, address };
      const block = blockAt(content, c.location.line);
      return block === null ? { dir, address } : { dir, address, block };
    };
  };
  const baseAt = locate(input.readBase);
  const headAt = locate(input.readHead);

  // every move with both sides resolved to a module directory
  const moduleDir = (dir: string, name: string): string | null => {
    const source = input.moduleSources?.(dir).get(name);
    if (!source) return null;
    const joined = posix.normalize(posix.join(dir || ".", source));
    return joined === "." ? "" : joined.replace(/\/$/, "");
  };
  const moves: { fromDir: string; from: string; toDir: string; to: string }[] = [];
  for (const [dir, list] of input.moved ?? []) {
    for (const m of list) {
      const fromDir = m.fromModule ? moduleDir(dir, m.fromModule) : dir;
      const toDir = m.toModule ? moduleDir(dir, m.toModule) : dir;
      if (fromDir !== null && toDir !== null)
        moves.push({ fromDir, from: m.from, toDir, to: m.to });
    }
  }

  const renamed = (place: Place): Place => {
    if (place.address === null) return place;
    // follow a chain (a → b, b → c); the bound stops a cycle
    let dir = place.dir;
    let address = place.address;
    for (let hops = 0; hops < moves.length; hops++) {
      const next = moves.find((m) => m.fromDir === dir && m.from === address);
      if (!next) break;
      dir = next.toDir;
      address = next.to;
    }
    return { dir, address };
  };

  const group = (concerns: Concern[], placeOf: (c: Concern) => Place) => {
    const byKey = new Map<string, DeltaFinding[]>();
    for (const concern of [...concerns].sort(byLocation)) {
      const place = placeOf(concern);
      const entry: DeltaFinding = {
        concern,
        address: place.address,
        ...(place.block ? { block: place.block } : {}),
      };
      const key = keyOf(concern, place.dir, place.address, place.block);
      const list = byKey.get(key);
      if (list) list.push(entry);
      else byKey.set(key, [entry]);
    }
    return byKey;
  };

  const base = group(input.base, (c) => renamed(baseAt(c)));
  const head = group(input.head, headAt);

  const introduced: DeltaFinding[] = [];
  const unchanged: DeltaFinding[] = [];
  const resolved: DeltaFinding[] = [];
  for (const [key, list] of head) {
    const before = base.get(key)?.length ?? 0;
    unchanged.push(...list.slice(0, before));
    introduced.push(...list.slice(before));
  }
  for (const [key, list] of base) {
    const after = head.get(key)?.length ?? 0;
    resolved.push(...list.slice(after));
  }

  if (input.headAddresses) {
    markPossibleRenames(introduced, resolved, input.headAddresses, input.baseAddresses);
  }

  return {
    introduced: introduced.sort((a, b) => byLocation(a.concern, b.concern)),
    resolved: resolved.sort((a, b) => byLocation(a.concern, b.concern)),
    unchanged: unchanged.sort((a, b) => byLocation(a.concern, b.concern)),
  };
}

/**
 * Pair a NEW resource with a vanished one — a resource whose findings resolved
 * because it no longer exists where it was: renamed within its module, or moved
 * under the same name to another directory (a resource extracted into a module
 * without a `moved` block).
 *
 * Resources pair one-to-one, as `moved` blocks do: Terraform rejects two blocks
 * with the same `from` or the same `to`, so a pairing made per finding — one new
 * bucket matched to two old ones because each shared a different rule — would
 * advise blocks that cannot be written. Each candidate pair scores the findings
 * the two resources share (rule by rule, instance by instance), the best pairs
 * are taken first, and ties fall to address order so the result is stable. Only
 * the shared findings of a pair are labelled; a rule the vanished resource never
 * broke is new on the renamed one too.
 */
function markPossibleRenames(
  introduced: DeltaFinding[],
  resolved: DeltaFinding[],
  headAddresses: (dir: string) => ReadonlySet<string>,
  baseAddresses: ((dir: string) => ReadonlySet<string>) | undefined,
): void {
  const byResource = (findings: DeltaFinding[]) => {
    const out = new Map<string, { dir: string; address: string; findings: DeltaFinding[] }>();
    for (const f of [...findings].sort((a, b) => byLocation(a.concern, b.concern))) {
      if (f.address === null) continue;
      const dir = dirOf(f.concern.location.file);
      const key = `${dir}|${f.address}`;
      const entry = out.get(key);
      if (entry) entry.findings.push(f);
      else out.set(key, { dir, address: f.address, findings: [f] });
    }
    return [...out.values()];
  };
  const vanished = byResource(resolved).filter((r) => !headAddresses(r.dir).has(r.address));
  // a resource the base already declared gained the finding; it was not renamed into place
  const appeared = byResource(introduced).filter((r) => !baseAddresses?.(r.dir).has(r.address));

  // the findings of `to` that match one of `from`'s, each of `from`'s used once
  const shared = (from: (typeof vanished)[number], to: (typeof appeared)[number]) => {
    const left = new Map<string, number>();
    for (const f of from.findings)
      left.set(ruleKey(f.concern), (left.get(ruleKey(f.concern)) ?? 0) + 1);
    return to.findings.filter((f) => {
      const n = left.get(ruleKey(f.concern)) ?? 0;
      if (n === 0) return false;
      left.set(ruleKey(f.concern), n - 1);
      return true;
    });
  };
  const order = (a: { dir: string; address: string }, b: { dir: string; address: string }) =>
    compareText(a.dir, b.dir) || compareText(a.address, b.address);
  const candidates = vanished.flatMap((from) =>
    appeared
      .filter(
        (to) =>
          // a `moved` block cannot change a resource's type
          typeOf(from.address) === typeOf(to.address) &&
          // renamed in place, or moved elsewhere under its own name
          (from.dir === to.dir) !== (from.address === to.address),
      )
      .map((to) => ({ from, to, findings: shared(from, to) }))
      .filter((p) => p.findings.length > 0),
  );
  candidates.sort(
    (a, b) => b.findings.length - a.findings.length || order(a.from, b.from) || order(a.to, b.to),
  );
  const used = new Set<object>();
  for (const { from, to, findings } of candidates) {
    if (used.has(from) || used.has(to)) continue;
    used.add(from);
    used.add(to);
    const file = from.findings[0]?.concern.location.file as string;
    for (const finding of findings) {
      finding.possiblyPreexisting = true;
      finding.renamedFrom = { address: from.address, file };
    }
  }
}

/** `aws_s3_bucket.logs` → `aws_s3_bucket`, `data.aws_iam_policy_document.x` → `data.aws_iam_policy_document`. */
function typeOf(address: string): string {
  return address.slice(0, address.lastIndexOf("."));
}

/** One resource that looks renamed (or moved to another directory) without a
 *  `moved` block, and how many introduced findings ride on it. */
export interface UndeclaredRename {
  from: { address: string; dir: string };
  to: { address: string; dir: string };
  findings: number;
}

/**
 * The possibly-pre-existing findings grouped by the rename behind them.
 *
 * Fifteen findings on one renamed bucket are one thing for the author to do —
 * add a `moved` block — not fifteen, and without that block `terraform apply`
 * destroys the old resource and creates the new one. So a verdict reads better
 * naming the resource once than listing every rule it carries. Order follows
 * the findings (which are sorted by location), so the output is stable.
 */
export function undeclaredRenames(introduced: readonly DeltaFinding[]): UndeclaredRename[] {
  const byPair = new Map<string, UndeclaredRename>();
  for (const f of introduced) {
    if (!f.possiblyPreexisting || !f.renamedFrom || f.address === null) continue;
    const from = { address: f.renamedFrom.address, dir: dirOf(f.renamedFrom.file) };
    const to = { address: f.address, dir: dirOf(f.concern.location.file) };
    const key = `${from.dir}|${from.address}|${to.dir}|${to.address}`;
    const seen = byPair.get(key);
    if (seen) seen.findings++;
    else byPair.set(key, { from, to, findings: 1 });
  }
  return [...byPair.values()];
}

function byLocation(a: Concern, b: Concern): number {
  return (
    compareText(a.location.file, b.location.file) ||
    (a.location.line ?? 0) - (b.location.line ?? 0) ||
    compareText(a.rule_id, b.rule_id)
  );
}

/** Every `resource` / `data` address declared in one file. */
export function declaredAddresses(hcl: string): string[] {
  return parseBlocks(hcl, ["resource", "data"]).flatMap((block) => blockAddress(block) ?? []);
}

/** A scan delta pinned to the commits it compared. */
export interface GateDelta extends ScanDelta {
  /** the merge base the head was compared against. */
  baseSha: string;
  /** the PR head commit. */
  headSha: string;
}
