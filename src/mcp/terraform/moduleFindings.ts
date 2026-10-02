/**
 * Findings inside a module the repository does not hold — a registry or git
 * module that `terraform init` or checkov fetched — moved to the module call
 * that instantiates it.
 *
 * Both scanners evaluate such a module with the caller's inputs, which is how an
 * insecure input (`block_public_acls = false`) shows up at all. But they report
 * the finding against the fetched copy: a path under `.terraform/modules`, under
 * checkov's download directory, or one trivy synthesises from the module source.
 * None of those is a file in the repository, so a review scoped to the roots a
 * change reaches drops the finding, and a fix loop points the agent at code it
 * must not edit. The call is where the finding is answered — through the
 * module's inputs — and where a reviewer reads the change.
 */
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { readTextCapped } from "#app/mcp/modules";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";

/** Where a scanner was told to put the modules it fetched, outside the tree. */
export interface FetchDir {
  /** the directory the scanner's paths are relative to. */
  cwd: string;
  dir: string;
}

/**
 * True when a scanner-reported path is a fetched module's copy, not repository
 * code: under terraform's or checkov's module directory in the tree, or under
 * the directory a scan had checkov download into. A path that merely leaves the
 * scanned directory is not enough — a scan of one root reports the repository's
 * own local modules as `../../modules/x`.
 */
export function isFetchedModulePath(file: string, fetchedInto?: FetchDir): boolean {
  const segments = file.replace(/\\/g, "/").split("/");
  if (segments.some((s) => s === ".terraform" || s === ".external_modules")) return true;
  if (!fetchedInto) return false;
  const rel = relative(fetchedInto.dir, resolve(fetchedInto.cwd, file));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** 1-based line of `module "<name>"` in `file`, or null when it is not there. */
export function moduleCallLine(cwd: string, file: string, name: string): number | null {
  const text = readTextCapped(join(cwd, file));
  if (text === null) return null;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const at = text.search(new RegExp(`^[ \\t]*module[ \\t]+"${escaped}"[ \\t]*\\{`, "m"));
  return at < 0 ? null : text.slice(0, at).split("\n").length;
}

/** `module.<name>…` → `<name>`, the call in the root that instantiates it. */
export function topModuleName(address: string): string | null {
  return /^module\.([^.[]+)/.exec(address)?.[1] ?? null;
}

export interface ModuleFinding {
  /** the concern as the scanner reported it, against the fetched copy. */
  concern: Concern;
  /** the call that instantiates the module, in the repository. */
  call: { file: string; line: number | null };
  /** the module resource the finding is about, e.g. `module.data.aws_s3_bucket.this`. */
  address: string;
}

/**
 * Re-locate each finding to its call, saying in the evidence which module
 * resource it is about and where in the module. Findings that land on the same
 * call under the same rule are one concern — a concern's identity is its rule
 * and location — so they are merged, every resource named: one concern per
 * resource would be collapsed by the dedupe anyway, and silently.
 */
export function relocateToCalls(findings: ModuleFinding[]): Concern[] {
  const merged = new Map<string, { concern: Concern; addresses: string[]; where: string[] }>();
  for (const { concern, call, address } of findings) {
    const bareRule = concern.rule_id.slice(concern.source.length + 1);
    const at = buildConcern({
      source: concern.source,
      rule: bareRule,
      file: call.file,
      line: call.line,
      severity: concern.severity,
      category: concern.category,
      evidence: concern.evidence,
      remediation_hint: concern.remediation_hint,
      // the scanner's snippet is the module's code; the location is now the call
      code_snippet: null,
      ...(concern.language ? { language: concern.language } : {}),
    });
    const where = `${posix.basename(concern.location.file)}:${concern.location.line ?? "?"}`;
    const prior = merged.get(at.id);
    if (!prior) merged.set(at.id, { concern: at, addresses: [address], where: [where] });
    else if (!prior.addresses.includes(address)) {
      prior.addresses.push(address);
      prior.where.push(where);
    }
  }
  return [...merged.values()].map(({ concern, addresses, where }) => ({
    ...concern,
    evidence:
      `${concern.evidence} — inside the module: ` +
      addresses.map((a, i) => `${a} (${where[i]})`).join(", "),
  }));
}
