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
 * A concern outside any resource block (a provider block, a file-level fmt
 * finding) keys on its file instead, as the lineage key does.
 *
 * `moved {}` blocks in the head map a base address onto its new name before
 * matching, so a declared rename is not read as a new finding. An undeclared
 * rename cannot be told apart from a new resource with certainty; when a
 * finding's resource appeared while one with the same rule vanished from the
 * same module, the new one is labelled possibly pre-existing rather than
 * guessed either way.
 *
 * Instances are counted, not collapsed: when one resource carries the same rule
 * twice (two open `ingress` blocks) and the PR adds a third, one is introduced.
 *
 * Pure: file access goes through the readers the caller passes in.
 */
import { posix } from "node:path";
import { parseBlocks, topLevelAssignments } from "#app/mcp/terraform/hcl";
import type { ReadRepoFile } from "#app/mcp/terraform/lineage";
import { resourceAddressAt } from "#app/mcp/terraform/suppressions";
import { bareRuleOf, type Concern } from "#app/mcp/terraform/types";

export interface DeltaFinding {
  concern: Concern;
  /** the enclosing resource address, after `moved {}` mapping on the base side. */
  address: string | null;
  /** an introduced finding whose resource may be an undeclared rename. */
  possiblyPreexisting?: true;
}

export interface ScanDelta {
  introduced: DeltaFinding[];
  resolved: DeltaFinding[];
  unchanged: DeltaFinding[];
}

export interface MovedBlock {
  from: string;
  to: string;
}

/**
 * The resource-level `moved {}` blocks in one file, with instance keys dropped:
 * a `count` → `for_each` migration moves `a[0]` to `a["x"]`, which is the same
 * resource to a finding. Module moves are left out — a finding is located in
 * the module's own source, which a `module.a` → `module.b` rename does not touch.
 */
export function parseMovedBlocks(hcl: string): MovedBlock[] {
  const out: MovedBlock[] = [];
  for (const block of parseBlocks(hcl, ["moved"])) {
    const attrs = new Map(topLevelAssignments(block.body).map((a) => [a.name, a.value]));
    const from = resourceOf(attrs.get("from"));
    const to = resourceOf(attrs.get("to"));
    if (from && to && from !== to) out.push({ from, to });
  }
  return out;
}

function resourceOf(ref: string | undefined): string | null {
  if (!ref || ref.startsWith("module.")) return null;
  const bare = ref.replace(/\[[^\]]*\]/g, "");
  return /^(?:data\.)?[A-Za-z_][\w-]*\.[A-Za-z_][\w-]*$/.test(bare) ? bare : null;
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
  /** every resource address declared in a head module directory; used to tell a
   *  vanished resource from a fixed one. Absent = the rename check is skipped. */
  headAddresses?: (dir: string) => ReadonlySet<string>;
}

const dirOf = (file: string): string => {
  const d = posix.dirname(file.replace(/\\/g, "/"));
  return d === "." ? "" : d;
};

const ruleKey = (c: Concern): string => `${c.source}|${bareRuleOf(c.source, c.rule_id)}`;

const keyOf = (c: Concern, address: string | null): string =>
  `${ruleKey(c)}|${dirOf(c.location.file)}|${address ?? `file:${c.location.file}`}`;

/**
 * The identity the delta matches a finding on, as it stands in the head. Stable
 * across pushes that leave the finding in place, so a review comment can carry
 * it and a later review can tell whether that finding is still introduced.
 */
export function findingKey(f: DeltaFinding): string {
  return keyOf(f.concern, f.address);
}

export function computeScanDelta(input: ScanDeltaInput): ScanDelta {
  const locate = (read: ReadRepoFile) => {
    const files = new Map<string, string | null>();
    return (c: Concern): string | null => {
      let content = files.get(c.location.file);
      if (content === undefined) {
        content = read(c.location.file);
        files.set(c.location.file, content);
      }
      return content === null ? null : resourceAddressAt(content, c.location.line);
    };
  };
  const baseAddress = locate(input.readBase);
  const headAddress = locate(input.readHead);

  const renamed = (dir: string, address: string): string => {
    const moves = input.moved?.get(dir);
    if (!moves?.length) return address;
    // follow a chain (a → b, b → c); the bound stops a cycle
    let current = address;
    for (let hops = 0; hops < moves.length; hops++) {
      const next = moves.find((m) => m.from === current)?.to;
      if (!next) break;
      current = next;
    }
    return current;
  };

  const group = (concerns: Concern[], address: (c: Concern) => string | null) => {
    const byKey = new Map<string, DeltaFinding[]>();
    for (const concern of [...concerns].sort(byLocation)) {
      const found = address(concern);
      const entry: DeltaFinding = { concern, address: found };
      const key = keyOf(concern, found);
      const list = byKey.get(key);
      if (list) list.push(entry);
      else byKey.set(key, [entry]);
    }
    return byKey;
  };

  const base = group(input.base, (c) => {
    const found = baseAddress(c);
    return found === null ? null : renamed(dirOf(c.location.file), found);
  });
  const head = group(input.head, headAddress);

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

  if (input.headAddresses) markPossibleRenames(introduced, resolved, input.headAddresses);

  return {
    introduced: introduced.sort((a, b) => byLocation(a.concern, b.concern)),
    resolved: resolved.sort((a, b) => byLocation(a.concern, b.concern)),
    unchanged: unchanged.sort((a, b) => byLocation(a.concern, b.concern)),
  };
}

/**
 * Pair an introduced finding on a NEW resource with a resolved one whose
 * resource no longer exists in the same module and that broke the same rule.
 * Each resolved finding pairs at most once.
 */
function markPossibleRenames(
  introduced: DeltaFinding[],
  resolved: DeltaFinding[],
  headAddresses: (dir: string) => ReadonlySet<string>,
): void {
  const vanished = resolved.filter((r) => {
    if (r.address === null) return false;
    return !headAddresses(dirOf(r.concern.location.file)).has(r.address);
  });
  const used = new Set<DeltaFinding>();
  for (const finding of introduced) {
    if (finding.address === null) continue;
    const dir = dirOf(finding.concern.location.file);
    const match = vanished.find(
      (r) =>
        !used.has(r) &&
        ruleKey(r.concern) === ruleKey(finding.concern) &&
        dirOf(r.concern.location.file) === dir &&
        r.address !== finding.address,
    );
    if (!match) continue;
    used.add(match);
    finding.possiblyPreexisting = true;
  }
}

function byLocation(a: Concern, b: Concern): number {
  return (
    a.location.file.localeCompare(b.location.file) ||
    (a.location.line ?? 0) - (b.location.line ?? 0) ||
    a.rule_id.localeCompare(b.rule_id)
  );
}

/** Every `resource` / `data` address declared in one file. */
export function declaredAddresses(hcl: string): string[] {
  return parseBlocks(hcl, ["resource", "data"]).flatMap((block) => {
    const [type, name] = block.labels;
    if (!type || !name) return [];
    return [block.keyword === "data" ? `data.${type}.${name}` : `${type}.${name}`];
  });
}

/** A scan delta pinned to the commits it compared. */
export interface GateDelta extends ScanDelta {
  /** the merge base the head was compared against. */
  baseSha: string;
  /** the PR head commit. */
  headSha: string;
}
