import { closeSync, existsSync, fstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { openWithinCwd, resolveWithinCwd } from "@arkwarden/sandbox/pathSafety";
import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { MODULE_HEADER, maskNonCode, unquoteLabel } from "#app/mcp/terraform/hcl";
import { log } from "#app/utils/cli";

/**
 * Terraform module support (module catalogue). Two related capabilities:
 *
 *  - **Module catalogue** — an operator-curated list of approved modules (a
 *    registry module like `terraform-aws-modules/vpc/aws`, or one of the org's
 *    own/house modules at a local path) that a fix/generation should PREFER over
 *    hand-rolling raw resources. Surfaced by `list_modules`.
 *  - **Module-source-aware fixes** — parse the repo's `module "x" { source = … }`
 *    blocks into a call-graph so a concern inside a *local* module is fixed at
 *    its SOURCE once (not patched at every call site), while a concern that would
 *    require editing a *registry/remote* module is flagged as out-of-repo.
 *    Surfaced by `terraform_module_graph`.
 *
 * The parsing is pure (no subprocess) and unit-tested; the tools just read files.
 */

// --- module catalogue ------------------------------------------------------

export interface ModuleCatalogueEntry {
  /** the local name to use in a `module "<name>"` block. */
  name: string;
  /** the `source` value, e.g. `terraform-aws-modules/vpc/aws` or `./modules/vpc`. */
  source: string;
  /** optional version constraint for a registry module. */
  version: string | null;
  /** classification of the source (registry / local / git / remote). */
  kind: ModuleSourceKind;
}

/** a version-looking token: `~> 5.0`, `>= 1.2`, `1.0.0`, `v2`, `< 4`. */
function looksLikeVersion(token: string): boolean {
  return /^[v~^]?[<>=]*\s*\d/.test(token) || /^[<>=]/.test(token);
}

/** derive a stable module name from a source when none was given. The most
 * meaningful name is the `//subdir`'s last segment when present
 * (`…/modules.git//aws/kms` → `kms`, `terraform-aws-modules/cloudwatch/aws//modules/log-group`
 * → `log-group`); else the registry module name; else the last path segment. */
function deriveName(source: string): string {
  const parsed = splitModuleSource(source);
  if (parsed.subdir) {
    const seg = parsed.subdir.split("/").filter(Boolean).pop();
    if (seg) return seg.replace(/[^A-Za-z0-9_-]/g, "_");
  }
  const cleaned = parsed.base.replace(/\.git$/, "").replace(/\/+$/, "");
  const registry = cleaned.match(
    /^(?:[^/]+\/)?([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)$/,
  );
  if (registry) return registry[2]!;
  const seg = cleaned.split(/[/]/).filter(Boolean).pop() ?? source;
  return seg.replace(/[^A-Za-z0-9_-]/g, "_");
}

// "dynamic" = the `source` is an EXPRESSION, not a string literal (Terraform
// 1.15 allows const variables in module source/version; OpenTofu has had early
// evaluation since 1.8). We cannot know what it resolves to without init-time
// values, so it must never be matched against the catalogue, never classified
// as external, and never silently dropped — it degrades to "dynamic —
// unresolved", stated rather than guessed.
export type ModuleSourceKind = "local" | "registry" | "git" | "remote" | "unknown" | "dynamic";

/**
 * What a git `?ref=` actually points at — and therefore whether it PINS.
 *
 * A `?ref=` is not a pin. `?ref=main` resolves to different module code
 * tomorrow, which is the precise thing pinning exists to prevent, and recording
 * it as pinned puts an untrue claim in the signed evidence bundle. The bundle is
 * the product, so a false assertion in it is worse than no assertion.
 *
 * Only `sha` is immutable. `tag` is pinned BY CONVENTION — git tags can be
 * moved, and nothing visible in a `.tf` file can tell you whether one was — so
 * the kind travels alongside `pinned` rather than being collapsed into it, and
 * the evidence says "pinned to tag v1.2.0" or "pinned to commit 9f8e7d6",
 * leaving the reader able to judge which they are looking at.
 *
 * Anything unrecognised is `unknown`, NOT a guess. "release-2024" is a
 * plausible tag and an equally plausible branch, and shape alone cannot settle
 * it; only resolving against the remote's refs can, which a detector-level
 * check has no network to do. Unknown therefore reports `pinned: false` — the
 * safe direction, since the cost is a reviewer looking at a line that turns out
 * to be fine, against a supply-chain claim that turns out to be false.
 */
export type RefKind = "sha" | "tag" | "branch" | "none" | "unknown";

/** Ref names that are branches wherever they appear. These are the defaults and
 *  integration branches every forge creates; none is ever an immutable release
 *  marker, so naming them is safer than inferring. */
const MOVING_REF_NAMES: ReadonlySet<string> = new Set([
  "main",
  "master",
  "head",
  "trunk",
  "develop",
  "development",
  "dev",
  "default",
  "latest",
  "edge",
  "next",
  "canary",
  "nightly",
  "unstable",
]);

/** an abbreviated-or-full git object id: 7–40 lowercase hex, and hex ONLY —
 *  `v1.2.0` and `1.2.0` contain dots, so they can never land here. */
const SHA_REF = /^[0-9a-f]{7,40}$/;

/**
 * A semver-shaped release marker, optionally component-scoped: `v1`, `v1.2.3`,
 * `1.2.3-rc.1`, `v2.0.0+build.5`, and the monorepo form `kms-v0.1.0` /
 * `aws/kms/v0.1.0` that real module repos tag with.
 *
 * Two deliberate tightenings, both to stop a BRANCH reading as a pin:
 *   - not a bare `v`-prefix test — `vnext` is a branch, not a version;
 *   - a version with no `v` must be a full `major.minor.patch`, so the
 *     component-scoped form cannot turn `release-2024` into a release tag.
 */
const SEMVER_REF =
  /^(?:[A-Za-z0-9._/-]+[-/])?(?:v\d+(?:\.\d+){0,2}|\d+\.\d+\.\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Classify a `?ref=` value. Pure, offline, and conservative by construction:
 * every path that is not positively identifiable returns `unknown`, which does
 * not pin.
 */
export function classifyRef(ref: string | null | undefined): RefKind {
  const value = ref?.trim();
  if (!value) return "none";
  if (MOVING_REF_NAMES.has(value.toLowerCase())) return "branch";
  // a `refs/heads/x` / `refs/tags/x` fully-qualified ref says which it is
  // outright, so take it at its word rather than shape-matching the leaf.
  if (value.startsWith("refs/heads/")) return "branch";
  if (value.startsWith("refs/tags/")) return "tag";
  if (SHA_REF.test(value)) return "sha";
  if (SEMVER_REF.test(value)) return "tag";
  return "unknown";
}

/** true when a ref identifies one fixed revision — the SHA outright, a tag by
 *  the convention that release tags are not moved. See [[RefKind]]. */
export function refPins(kind: RefKind): boolean {
  return kind === "sha" || kind === "tag";
}

export interface ParsedModuleSource {
  /** the full original source string. */
  raw: string;
  /** the source with the `//subdir` selector and `?query` stripped. */
  base: string;
  /** the `//subdir` path within the module repo/package, or null. */
  subdir: string | null;
  /** the `?ref=` revision (git tag/branch/commit), or null. This is how git
   * modules PIN a version — Terraform has no `version` attribute for them. */
  ref: string | null;
  /** what that ref points at, and so whether it pins at all. See [[RefKind]]. */
  refKind: RefKind;
  kind: ModuleSourceKind;
}

/**
 * Split a Terraform module `source` into its base, `//subdir` selector, and
 * `?ref=` revision — the three parts Terraform's go-getter syntax composes
 * (`git::https://host/repo.git//subdir?ref=v1`,
 * `terraform-aws-modules/cloudwatch/aws//modules/log-group`). The `//` separator
 * is the one NOT part of a `://` scheme. Pure; underpins classification + the
 * version a git module is pinned at.
 */
export function splitModuleSource(raw: string): ParsedModuleSource {
  let rest = raw.trim();

  // `?query` → pull out ref=.
  let ref: string | null = null;
  const q = rest.indexOf("?");
  if (q >= 0) {
    const query = rest.slice(q + 1);
    rest = rest.slice(0, q);
    const refMatch = query.match(/(?:^|&)ref=([^&]+)/);
    if (refMatch) {
      try {
        ref = decodeURIComponent(refMatch[1]!);
      } catch {
        ref = refMatch[1]!;
      }
    }
  }

  // `//subdir` — the first `//` that isn't the `://` of a scheme.
  let subdir: string | null = null;
  const sep = rest.match(/(?<!:)\/\//);
  if (sep && sep.index !== undefined) {
    subdir = rest.slice(sep.index + 2) || null;
    rest = rest.slice(0, sep.index);
  }

  return { raw, base: rest, subdir, ref, refKind: classifyRef(ref), kind: classifyBase(rest) };
}

/** classify a source's BASE (no subdir/query). */
function classifyBase(base: string): ModuleSourceKind {
  const s = base.trim();
  if (!s) return "unknown";
  if (s.startsWith("./") || s.startsWith("../") || s.startsWith("/") || /^[A-Za-z]:[\\/]/.test(s)) {
    return "local";
  }
  if (
    s.startsWith("git::") ||
    s.startsWith("git@") ||
    /(?:^|\/)github\.com\//.test(s) ||
    /\.git$/.test(s) ||
    s.includes("bitbucket.org") ||
    s.startsWith("hg::")
  ) {
    return "git";
  }
  if (/^(?:s3|gcs|http|https|mercurial|oci)[:]/.test(s)) {
    return "remote";
  }
  // host-prefixed or bare registry shorthand: [host/]namespace/name/provider
  if (/^(?:[A-Za-z0-9.-]+\/)?[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(s)) {
    return "registry";
  }
  return "unknown";
}

/**
 * Classify a Terraform module `source` string (the full value, including any
 * `//subdir` / `?ref=`). Mirrors Terraform's own source resolution: a
 * `./`/`../`/absolute path is LOCAL; a `git::`/`github.com`/`.git`/`bitbucket.org`
 * source is GIT; an `s3::`/`gcs::`/`http(s)` archive is REMOTE; a bare
 * `namespace/name/provider` (optionally host-prefixed, optionally with a
 * `//submodule` path) is a REGISTRY ref.
 */
export function classifyModuleSource(source: string): ModuleSourceKind {
  return splitModuleSource(source).kind;
}

/**
 * Parse the operator's `module_catalogue` input into structured entries. Accepts
 * newline- and/or comma-separated entries, each:
 *   `[name=]<source>[ <version>]`
 * e.g. `vpc=terraform-aws-modules/vpc/aws ~> 5.0`, `terraform-aws-modules/s3-bucket/aws`,
 * `./modules/networking`. Name is optional (derived from the source when absent);
 * version applies to registry sources.
 */
export function parseModuleCatalogue(raw: string | undefined): ModuleCatalogueEntry[] {
  if (!raw) return [];
  const out: ModuleCatalogueEntry[] = [];
  const seen = new Set<string>();
  for (const token of tokenizeCatalogue(raw)) {
    // `org:<name>` is a DIRECTIVE TO ENUMERATE, not a module source, and must
    // never survive into an entry. Left in, `classifyBase` would call it
    // `unknown` and `deriveName` would call it `org_acme`, so the agent would be
    // offered a module whose `source` no Terraform can resolve — a candidate
    // that cannot fail until the refactor PR is already written. The tokenizer
    // flags a MALFORMED or name-prefixed org token too, so it is dropped here
    // rather than degrading into that same junk entry; the resolver reports it.
    if (token.isOrgDirective) continue;
    const { name, body } = token;
    // split source and optional trailing version constraint on whitespace.
    const parts = body.split(/\s+/);
    let source = parts[0] ?? "";
    let version: string | null = null;
    if (parts.length > 1 && looksLikeVersion(parts.slice(1).join(" "))) {
      version = parts.slice(1).join(" ");
    } else if (parts.length > 1) {
      source = parts.join(" ");
    }
    if (!source) continue;
    const parsed = splitModuleSource(source);
    // a git module pins its version via `?ref=` (no `version` attribute), so
    // fall back to the ref when no explicit version token was given.
    const effectiveVersion = version ?? parsed.ref;
    const finalName = name ?? deriveName(source);
    const dedupeKey = `${finalName}|${source}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({ name: finalName, source, version: effectiveVersion, kind: parsed.kind });
  }
  return out;
}

/** The `org:` catalogue prefix. Not a Terraform source scheme — see below. */
export const ORG_SOURCE_PREFIX = "org:";

/**
 * A legal `name=` prefix: a bare identifier, so a registry source's slashes are
 * never mistaken for a name split.
 *
 * Exported because anything GENERATING a catalogue entry has to check it. A
 * name that fails this is not dropped on re-parse — the whole `name=source`
 * string becomes the source, which classifies as a plausible-looking entry and
 * only fails once a refactor PR has been written against it.
 */
export const CATALOGUE_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** One catalogue token: split once, classified once. */
export interface CatalogueToken {
  /** exactly as written, for diagnostics. */
  raw: string;
  /** the `name=` prefix when the left side is a legal identifier, else null. */
  name: string | null;
  /** what follows the name prefix — a module source, or an `org:` directive. */
  body: string;
  /** true when {@link body} is an `org:` directive rather than a source. */
  isOrgDirective: boolean;
}

/**
 * Split a catalogue string into tokens ONCE.
 *
 * Every reader used to re-split the raw string with its own rule for spotting
 * `org:`, and they disagreed. `acme=org:acme` — a natural thing to write, given
 * the documented `[name=]<source>` grammar — was seen as an org by none of them
 * and as a source by none either: no expansion, no warning, no candidate, and
 * nothing connecting the operator's line to the empty catalogue they got. One
 * tokenizer means a new directive cannot reintroduce that three ways at once.
 */
export function tokenizeCatalogue(raw: string | undefined): CatalogueToken[] {
  if (!raw) return [];
  const out: CatalogueToken[] = [];
  for (const piece of raw.split(/[\n,]+/)) {
    const entry = piece.trim();
    if (!entry) continue;
    let name: string | null = null;
    let body = entry;
    const eq = entry.indexOf("=");
    if (eq > 0) {
      const lhs = entry.slice(0, eq).trim();
      if (CATALOGUE_NAME.test(lhs)) {
        name = lhs;
        body = entry.slice(eq + 1).trim();
      }
    }
    out.push({
      raw: entry,
      name,
      body,
      // Case-insensitive: `ORG:acme` is the same operator intent, and matching
      // it strictly would drop it into the junk-source path the exclusion exists
      // to prevent.
      isOrgDirective: body.toLowerCase().startsWith(ORG_SOURCE_PREFIX),
    });
  }
  return out;
}

/**
 * A GitHub org or user login: 1–39 chars, alphanumerics and hyphens, never
 * leading or trailing a hyphen. Anchored, because the whole value of validating
 * here is that a typo is reported rather than turned into an API call for a
 * login that cannot exist.
 */
const ORG_SOURCE = /^org:([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)$/;

/**
 * The `org:<name>` entries in a catalogue — "treat every module repo in this
 * GitHub org as a candidate" — separated from the malformed ones.
 *
 * This is a DIRECTIVE, not a source: it names a place to enumerate, and the
 * enumeration needs a GitHub client that the detector deliberately does not
 * have (`moduleExtraction.ts` is pure parsing over files already on disk, and
 * `LocalToolContext` carries no octokit by construction). So the expansion
 * happens once at the Action layer, where a token exists, and rewrites the
 * catalogue string into ordinary entries before any detector reads it — which
 * is why nothing downstream of here needs to know this form exists.
 *
 * `malformed` is returned rather than dropped because the failure it catches is
 * silent by nature. `org:my_org` (underscore — not a legal GitHub login) parsed
 * as nothing at all would leave an operator with an empty catalogue, a run that
 * proposed no module, and no indication that the line they wrote was the
 * reason. The resolver warns with the token in hand.
 */
export function parseOrgSources(raw: string | undefined): { orgs: string[]; malformed: string[] } {
  const orgs: string[] = [];
  const malformed: string[] = [];
  for (const token of tokenizeCatalogue(raw)) {
    if (!token.isOrgDirective) continue;
    // Match the normalised body, so `acme=ORG:acme` reaches the same verdict as
    // `org:acme` — every form the tokenizer calls a directive is answered here,
    // as an org or as a reported malformation, and never with silence.
    const match = ORG_SOURCE.exec(
      `${ORG_SOURCE_PREFIX}${token.body.slice(ORG_SOURCE_PREFIX.length)}`,
    );
    if (!match?.[1]) {
      malformed.push(token.raw);
      continue;
    }
    if (!orgs.includes(match[1])) orgs.push(match[1]);
  }
  return { orgs, malformed };
}

/**
 * Warn about `org:` tokens the CURRENT surface cannot expand.
 *
 * Expansion needs a GitHub client, which the Action layer has and the offline
 * CLI surfaces deliberately do not. Those surfaces still accept the same
 * `--module-catalogue` string, so an operator can hand one a form the docs
 * advertise and get an empty catalogue, no candidates, and no diagnostic — the
 * silence `malformed` exists to prevent, one surface over.
 */
export function warnUnexpandableOrgSources(raw: string | undefined, surface: string): void {
  const directives = tokenizeCatalogue(raw)
    .filter((token) => token.isOrgDirective)
    .map((token) => token.raw);
  if (directives.length === 0) return;
  log.warning(
    `module_catalogue: ${surface} cannot expand ${directives.join(", ")} — enumerating an org ` +
      `needs a GitHub token, which this surface does not take. Ignored. Name the modules ` +
      `explicitly here, or run the catalogue through the Action, which expands them.`,
  );
}

// --- module call-graph ---------------------------------------------

export interface ModuleBlock {
  /** the local name in `module "<name>" { … }`. */
  name: string;
  source: string;
  /** the declared version — the `version` attribute (registry) or the git
   * `?ref=` (git), whichever is present; null when neither is given. NOTE this
   * is what was WRITTEN, not proof of a pin: `~> 5.0` and `?ref=main` both land
   * here and neither pins. [[refKind]] and [[isExactVersion]] settle that. */
  version: string | null;
  /** what the git `?ref=` points at — `none` for a registry/local module or a
   * git source with no ref at all. See [[RefKind]]. */
  refKind: RefKind;
  /** the `//subdir` selector within the module package, or null. */
  subdir: string | null;
  kind: ModuleSourceKind;
  /** the file the `module` block was declared in (repo-relative). */
  declaredIn: string;
}

/**
 * True when a registry `version` names ONE version rather than a range.
 *
 * The git half of this file is careful that `?ref=main` does not count as a
 * pin; a registry `version = "~> 5.0"` is the same claim in different syntax
 * and floats the same way — a new 5.x publish changes the module code with no
 * commit in the consuming repo. `5.2.1` and `= 5.2.1` pin; every operator that
 * admits more than one version does not.
 */
export function isExactVersion(version: string | null | undefined): boolean {
  const v = version?.trim();
  if (!v) return false;
  return /^=?\s*\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(v);
}

/**
 * Parse every `module "<name>" { … }` block in some HCL into its name, source,
 * pinned version, and subdir. Brace-matched so nested blocks (e.g. a
 * `providers = { … }` map inside the module block) don't confuse it. The version
 * comes from the `version` attribute (registry modules) OR the source's `?ref=`
 * (git modules), so a git-pinned module isn't reported as unpinned. `declaredIn`
 * is filled by the caller; here it's "".
 */
export function parseModuleBlocks(text: string): ModuleBlock[] {
  const out: ModuleBlock[] = [];
  // comments and heredoc bodies blanked (offsets unchanged): a commented-out call is not a call
  const hcl = maskNonCode(text);
  const re = new RegExp(MODULE_HEADER, "g");
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((m = re.exec(hcl)) !== null) {
    const name = unquoteLabel(m[1]!);
    const braceStart = re.lastIndex - 1;
    let depth = 0;
    let end = -1;
    for (let i = braceStart; i < hcl.length; i++) {
      if (hcl[i] === "{") depth++;
      else if (hcl[i] === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) break;
    const body = hcl.slice(braceStart + 1, end);
    const source = body.match(/(?:^|\n)\s*source\s*=\s*"([^"]+)"/)?.[1] ?? "";
    const versionAttr = body.match(/(?:^|\n)\s*version\s*=\s*"([^"]+)"/)?.[1] ?? null;
    re.lastIndex = end + 1;
    if (!source) {
      // TF 1.15 / OpenTofu: `source` may be an expression (a const variable).
      // A block with a NON-literal source used to vanish from the graph here —
      // invisible to the catalogue, the call-graph and the fix router. Degrade
      // to an explicit "dynamic" entry instead: the expression text is carried
      // as the source so a reader can see WHAT didn't resolve.
      const dynamic = body.match(/(?:^|\n)\s*source\s*=\s*([^\s"][^\n]*)/)?.[1]?.trim();
      if (dynamic) {
        out.push({
          name,
          source: dynamic,
          version: versionAttr,
          // an unresolved source has no ref to classify; "none" states that
          // rather than implying a ref was looked at and found wanting.
          refKind: "none",
          subdir: null,
          kind: "dynamic",
          declaredIn: "",
        });
      }
      continue;
    }
    const parsed = splitModuleSource(source);
    out.push({
      name,
      source,
      version: versionAttr ?? parsed.ref,
      refKind: parsed.refKind,
      subdir: parsed.subdir,
      kind: parsed.kind,
      declaredIn: "",
    });
  }
  return out;
}

export interface ModuleGraph {
  /** every `module` block found, with its classified source. */
  modules: ModuleBlock[];
  /** local module source dirs (repo-relative), each with the caller files that
   * reference it — fix a concern in one of these dirs ONCE at the source. */
  localModuleDirs: { dir: string; callers: string[] }[];
  /**
   * Every dir in the repo that IS a module, whether or not anything calls it:
   * `localModuleDirs` plus the dirs that pass the structural test.
   *
   * The call graph alone cannot answer "is this a module", and both readings
   * are wrong in opposite directions. A module nobody has adopted yet is
   * invisible to it — which is exactly the standard a repo is converging on,
   * the moment before it converges. And its own resources then look like a
   * root's, so a detector will offer to extract a module out of a module.
   *
   * One field so every consumer agrees about a given directory. Two independent
   * definitions of "house module" disagreed on the same dir before this existed.
   */
  houseModuleDirs: string[];
  /** count of registry/git/remote module references — concerns that live inside
   * one of these are NOT editable in this repo (open an issue instead). */
  externalCount: number;
}

/**
 * A directory that is a MODULE rather than a root configuration.
 *
 * Structural, not positional: at least one `variable` block, at least one
 * `resource`, and no top-level `provider`. A root configures a provider; a
 * module is handed one.
 *
 * Deliberately NOT a `modules/` path-segment convention. That test both
 * over- and under-matches: `infra/modules/prod` is an environment ROOT that
 * happens to sit under the segment, and `tf-modules/vpc` is a module that does
 * not. Getting it wrong in the first direction silences the detector across a
 * whole tree; in the second it proposes extracting a module out of a module.
 */
export function isModuleDir(hcl: string): boolean {
  if (/(?:^|\n)\s*provider\s+(?:"|[A-Za-z_])/.test(hcl)) return false;
  if (!/(?:^|\n)\s*variable\s+(?:"|[A-Za-z_])/.test(hcl)) return false;
  return /(?:^|\n)\s*resource\s+(?:"|[A-Za-z_])/.test(hcl);
}

// per-file byte cap for HCL reads. real .tf files are a few KB; anything this
// large is generated or hostile, and concatenating unbounded files risks V8's
// ~1 GiB string limit — an OOM-crash vector on attacker-supplied repos. an
// oversize file is skipped exactly like an unreadable one.
export const MAX_TF_FILE_BYTES = 5 * 1024 * 1024;
// aggregate cap for call sites that concatenate many files into one string.
export const MAX_TF_TOTAL_BYTES = 50 * 1024 * 1024;

/** read a text file, returning null for unreadable OR oversize (> cap bytes)
 * files — the byte-cap complement of the walk's "unreadable ⇒ skip". */
export function readTextCapped(path: string, cap = MAX_TF_FILE_BYTES): string | null {
  try {
    if (statSync(path).size > cap) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** {@link readTextCapped} for a path the agent chose, directly or through a dir it named:
 * opened with `openWithinCwd`, so it stays inside `cwd` and a file that is a link out of
 * it, or one swapped for a link after the check, is skipped rather than followed. */
export function readTextWithinCwd(
  cwd: string,
  userPath: string,
  cap = MAX_TF_FILE_BYTES,
): string | null {
  let fd: number;
  try {
    fd = openWithinCwd(cwd, userPath);
  } catch {
    return null;
  }
  try {
    if (fstatSync(fd).size > cap) return null;
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Directories never worth descending into: version control, dependency trees,
 * and tool-managed caches or build output.
 *
 * WHY THIS MATTERS BEYOND SPEED. Terraform frequently lives beside code that is
 * not Terraform — Python for Lambdas, a TypeScript service, a JVM build — and
 * those ecosystems leave behind orders of magnitude more files than the estate
 * itself. Enumerating them is pure waste for a `.tf` walk, and for the language
 * DETECTION walk it is worse than waste: that walk is bounded by how many files
 * it has looked at, so cache noise can exhaust the budget before the real
 * manifests are reached, and a Dockerfile or Kubernetes manifest then never gets
 * scanned at all. On a repo with a dozen Python services this walk spent 48 ms
 * enumerating 4,608 `__pycache__`/`.tox` files to find 40 `.tf` ones.
 *
 * WHAT IS NOT HERE, AND DELIBERATELY. Only names that are unambiguously
 * tool-owned are listed. Generic words — `dist`, `build`, `out`, `target`,
 * `vendor`, `env`, `modules` — are NOT skipped however tempting, because each is
 * a plausible name for a directory of hand-written Terraform: `env/prod/main.tf`
 * is one of the most common estate layouts there is, and modules do get vendored
 * into `vendor/`. Skipping a directory is refusing to analyse whatever is in it,
 * so the bar is "this name cannot mean anything a human wrote", not "this name
 * is usually generated".
 */
const SKIP_DIRS = new Set([
  // version control
  ".git",
  ".svn",
  ".hg",
  // terraform's own working state and vendored copies, and checkov's default
  // download directory for the modules a scan fetches
  ".terraform",
  ".terragrunt-cache",
  ".external_modules",
  // language dependency trees / virtualenvs
  ".venv",
  "venv",
  "node_modules",
  ".yarn",
  ".pnpm-store",
  ".bundle",
  ".direnv",
  // editors
  ".idea",
  ".vscode",
  // python tool caches and build metadata
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".nox",
  ".eggs",
  "htmlcov",
  // js/jvm/dart build caches
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".parcel-cache",
  ".gradle",
  ".dart_tool",
  ".cache",
  // synthesised IaC output — generated from source elsewhere in the repo, so a
  // finding here names a file nobody can usefully edit.
  "cdk.out",
  "cdktf.out",
  ".serverless",
  ".aws-sam",
]);

/**
 * The skip list, for the other bounded walk in this codebase.
 *
 * Exported because [[detectIacLanguages]] kept its own copy annotated "mirror
 * walkTfFiles' bounds" — a mirror that had to be maintained by hand and would
 * drift the moment either side changed. One list, two walks.
 */
export const WALK_SKIP_DIRS: ReadonlySet<string> = SKIP_DIRS;

/**
 * Recursively list `*.tf` files under `cwd`, repo-relative (POSIX), skipping
 * cache/VCS/dep dirs. Bounded by depth and a file cap so a huge monorepo can't
 * stall the walk. Real Terraform repos (e.g. a typical monorepo) keep their root config in
 * a subdir (`terraform/`) with house modules in `terraform/modules/` and even a
 * second root (`terraform/core/`) — a single-level read misses all of that, so
 * we walk the tree.
 */
export function walkTfFiles(cwd: string, maxDepth = 8, cap = 2000): string[] {
  return walkFilesBySuffix(cwd, ".tf", maxDepth, cap);
}

/** the default bounds, named so a caller reporting a truncated walk can state
 *  which limit it hit without duplicating the numbers. */
const WALK_MAX_DEPTH = 8;
const WALK_FILE_CAP = 2000;

/**
 * A bounded walk together with WHETHER IT WAS BOUNDED.
 *
 * The bounds themselves are sound — an unbounded recursive walk over a monorepo
 * is a real hazard, and that is why they exist. What is not sound is hitting one
 * silently: a scan that stopped at file 2,000 reports on 2,000 files and says
 * nothing about the rest, so an estate larger than the cap gets a clean bill of
 * health for code nobody opened. That is the same failure the native pack
 * already refuses one level down, where a rule that could not run is reported
 * `inconclusive` rather than folded into "found nothing".
 *
 * `truncated` names the limit that stopped the walk, so a caller can surface the
 * gap the way it surfaces any other partial coverage. `null` means the walk saw
 * the whole tree.
 */
export interface WalkResult {
  files: string[];
  truncated: { reason: "file-cap" | "max-depth"; cap: number; maxDepth: number } | null;
  /** symlinks whose name matches a sought suffix: not followed and not in `files`, but a
   *  tool that does follow them (Terraform, a scanner) reads them. Absent when there are none. */
  symlinks?: string[];
}

export function walkFilesBySuffixDetailed(
  cwd: string,
  suffix: string | readonly string[],
  maxDepth = WALK_MAX_DEPTH,
  cap = WALK_FILE_CAP,
): WalkResult {
  const suffixes = typeof suffix === "string" ? [suffix] : suffix;
  const matches = (name: string): boolean => suffixes.some((s) => name.endsWith(s));
  const out: string[] = [];
  const symlinks: string[] = [];
  // Depth truncation is only a real gap when the walk was CUT SHORT by it —
  // a tree shallower than the limit is fully seen. So it is recorded when a
  // directory is actually refused for depth, not merely when one is deep —
  // and even then only when the refused directory could hold what the walk
  // sought (the probe in `visit` below).
  let hitDepth = false;
  // Likewise the cap: a tree holding EXACTLY `cap` files was seen in full, so
  // the count alone cannot distinguish "stopped early" from "finished on the
  // boundary". Only an actual refusal does, and reporting a gap that isn't
  // there would have `standards_report` disclaim coverage it genuinely had.
  let hitCap = false;
  const visit = (dir: string, rel: string, depth: number): void => {
    if (depth > maxDepth) {
      // Refused for depth — but that is a coverage gap only when the
      // directory could actually hold what the walk was looking for. Probe
      // it one level without descending: a matching file is evidence the
      // walk missed, and a subdirectory (one the walk would not have skipped
      // anyway) hides content nobody read. A deep chain of nothing relevant
      // — a vendored JS tree, a fixtures dir — was seen in full, and a false
      // gap here silently disables every caller that fails open on one.
      let entries: import("node:fs").Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return; // unreadable is a smaller tree at any depth, never a truncated one
      }
      for (const e of entries) {
        if ((e.isDirectory() && !SKIP_DIRS.has(e.name)) || (e.isFile() && matches(e.name))) {
          hitDepth = true;
          return;
        }
      }
      return;
    }
    if (out.length >= cap) {
      hitCap = true;
      return;
    }
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // SORTED, and it is load-bearing rather than tidiness. `readdirSync` returns
    // filesystem order, which differs between the ext4 runner and the NTFS
    // workstation — and this walk is capped. An unsorted walk therefore drops a
    // DIFFERENT set of files on different hosts, so the extraction detector's
    // clusters, the candidates its own cap truncates, and the selection reason a
    // PR ends up stating all vary by machine. The per-candidate ranking is a
    // total order for exactly this reason; the input it ranks has to be one too.
    entries.sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const e of entries) {
      if (out.length >= cap) {
        hitCap = true;
        return;
      }
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        visit(join(dir, e.name), rel ? `${rel}/${e.name}` : e.name, depth + 1);
      } else if (e.isFile() && matches(e.name)) {
        out.push(rel ? `${rel}/${e.name}` : e.name);
      } else if (e.isSymbolicLink() && matches(e.name)) {
        symlinks.push(rel ? `${rel}/${e.name}` : e.name);
      }
    }
  };
  visit(cwd, "", 0);
  // The cap is reported in preference to the depth limit: it is the harder
  // stop (the walk abandons whole directories mid-stream), and a walk that hit
  // both is understated by naming only the depth.
  const truncated: WalkResult["truncated"] = hitCap
    ? { reason: "file-cap", cap, maxDepth }
    : hitDepth
      ? { reason: "max-depth", cap, maxDepth }
      : null;
  return symlinks.length > 0 ? { files: out, truncated, symlinks } : { files: out, truncated };
}

/**
 * The same bounded walk for any file suffix. `.tfquery.hcl` (Terraform 1.14
 * query files) lives outside `*.tf` deliberately — it is discovery input, not
 * managed configuration — so it needs its own walk rather than a widened `.tf`
 * one, which would sweep query files into every path that assumes "`.tf` ⇒
 * remediable".
 *
 * Given several suffixes it walks once and returns a file matching any of them; the
 * cap then bounds the files of ALL the suffixes together.
 *
 * Returns the paths alone. Callers that must not report on a partial tree as if
 * it were whole use {@link walkFilesBySuffixDetailed}.
 */
export function walkFilesBySuffix(
  cwd: string,
  suffix: string | readonly string[],
  maxDepth = 8,
  cap = 2000,
): string[] {
  return walkFilesBySuffixDetailed(cwd, suffix, maxDepth, cap).files;
}

/** normalize a POSIX path, resolving `.`/`..` segments. */
function normalizeRel(path: string): string {
  const parts: string[] = [];
  for (const seg of path.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}

/**
 * Walk `cwd` recursively and build the module call-graph across every Terraform
 * file (root + subdir roots + nested modules). A local module's dir is resolved
 * RELATIVE TO THE DECLARING FILE (`./modules/x` in `core/main.tf` → `core/modules/x`),
 * not to `cwd`, so the graph is correct for multi-root repos.
 */
export function collectModuleGraph(cwd: string): ModuleGraph {
  const modules: ModuleBlock[] = [];
  const files = walkTfFiles(cwd);
  // Concatenated HCL per directory, accumulated from the SAME read that feeds
  // the call graph. The structural module test needs a whole directory's text,
  // and re-walking the tree to get it was costing two extra full passes.
  const textByDir = new Map<string, string>();
  for (const f of files) {
    const text = readTextCapped(join(cwd, f));
    if (text === null) continue;
    const dir = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
    textByDir.set(dir, `${textByDir.get(dir) ?? ""}${text}\n`);
    for (const block of parseModuleBlocks(text)) {
      modules.push({ ...block, declaredIn: f });
    }
  }
  // group local module dirs → caller files. Resolve the source against the
  // declaring file's directory so relative paths from a subdir root land right.
  const byDir = new Map<string, Set<string>>();
  let externalCount = 0;
  for (const mod of modules) {
    if (mod.kind === "local") {
      const callerDir = mod.declaredIn.includes("/")
        ? mod.declaredIn.slice(0, mod.declaredIn.lastIndexOf("/"))
        : "";
      const raw = mod.source.replace(/\\/g, "/");
      const dir = normalizeRel(callerDir ? `${callerDir}/${raw}` : raw);
      const set = byDir.get(dir) ?? new Set<string>();
      set.add(mod.declaredIn);
      byDir.set(dir, set);
    } else if (mod.kind !== "unknown" && mod.kind !== "dynamic") {
      // "dynamic" is deliberately NOT external: we don't know where it points,
      // and counting a maybe-local module as external would mis-route its fix.
      externalCount++;
    }
  }
  const localModuleDirs = [...byDir.entries()]
    .map(([dir, callers]) => ({ dir, callers: [...callers].sort() }))
    .sort((a, b) => a.dir.localeCompare(b.dir));

  // Called dirs are modules by definition — something adopted them. The rest
  // have to earn it structurally.
  const houseDirs = new Set(localModuleDirs.map((d) => d.dir));
  for (const [dir, text] of textByDir) {
    if (!dir || houseDirs.has(dir)) continue;
    if (isModuleDir(text)) houseDirs.add(dir);
  }
  const houseModuleDirs = [...houseDirs].sort((a, b) => a.localeCompare(b, "en"));

  return { modules, localModuleDirs, houseModuleDirs, externalCount };
}

/**
 * dependency-aware fix ordering. Order the repo's LOCAL module dirs so a
 * module that others depend on is fixed BEFORE its dependents — sequencing
 * remediation PRs so they don't conflict (a fix at a shared module source
 * propagates to callers; fixing the caller first would be redundant or clash).
 *
 * Builds edges among local module dirs: a `module` block declared inside local
 * dir A whose source resolves to local dir B means "A depends on B", so B must
 * come first. Returns a stable topological order (Kahn's algorithm, ties broken
 * by path) of the local module dirs; cycle-safe (any leftover nodes are appended
 * in sorted order). Pure. The remaining non-module (root) files are fixed after
 * every local module they call — the caller dirs are in each entry's `callers`.
 */
export function dependencyOrderedModuleDirs(graph: ModuleGraph): string[] {
  const dirs = graph.localModuleDirs.map((d) => d.dir);
  const dirSet = new Set(dirs);
  // dependsOn[A] = set of local dirs A depends on (A's blocks point at them).
  const dependsOn = new Map<string, Set<string>>();
  for (const d of dirs) dependsOn.set(d, new Set());
  for (const mod of graph.modules) {
    if (mod.kind !== "local") continue;
    // which local module dir does the DECLARING file live in? (else it's a root)
    const declDir = mod.declaredIn.includes("/")
      ? mod.declaredIn.slice(0, mod.declaredIn.lastIndexOf("/"))
      : "";
    // the MOST-SPECIFIC (longest) containing local module dir — not just the
    // first match, or a block in a nested module (`modules/net/subnet`) would be
    // mis-attributed to an outer one (`modules/net`), corrupting the order.
    const ownerDir = [...dirSet]
      .filter((d) => declDir === d || declDir.startsWith(`${d}/`))
      .sort((a, b) => b.length - a.length)[0];
    if (!ownerDir) continue; // declared in a root, not inside a local module
    // resolve the block's source dir (relative to the declaring file's dir).
    const callerDir = declDir;
    const raw = mod.source.replace(/\\/g, "/");
    const targetDir = normalizeRel(callerDir ? `${callerDir}/${raw}` : raw);
    if (dirSet.has(targetDir) && targetDir !== ownerDir) {
      dependsOn.get(ownerDir)?.add(targetDir);
    }
  }
  // Kahn: emit a dir once all dirs it depends on are emitted. Ties by path.
  const emitted: string[] = [];
  const done = new Set<string>();
  const remaining = new Set(dirs);
  while (remaining.size > 0) {
    const ready = [...remaining]
      .filter((d) => [...(dependsOn.get(d) ?? [])].every((dep) => done.has(dep)))
      .sort((a, b) => a.localeCompare(b));
    if (ready.length === 0) {
      // a cycle — append the rest deterministically and stop.
      for (const d of [...remaining].sort((a, b) => a.localeCompare(b))) emitted.push(d);
      break;
    }
    for (const d of ready) {
      emitted.push(d);
      done.add(d);
      remaining.delete(d);
    }
  }
  return emitted;
}

/**
 * The house module `file` sits in, or null when it sits in a root.
 *
 * Matches against `houseModuleDirs`, so a module nobody calls yet still counts:
 * a concern there is fixed at the module SOURCE either way, and a detector must
 * not offer to extract a module out of one. `callers` is empty for a dir nothing
 * has adopted — the caller list is what propagates, not what qualifies.
 *
 * The most-specific (longest) containing dir wins, so a file in a nested module
 * is attributed to the nested one rather than its parent.
 */
export function isInHouseModule(
  file: string,
  graph: ModuleGraph,
): { dir: string; callers: string[] } | null {
  const f = file.replace(/\\/g, "/").replace(/^\.\//, "");
  const owner = graph.houseModuleDirs
    .filter((dir) => f === dir || f.startsWith(`${dir}/`))
    .sort((a, b) => b.length - a.length)[0];
  if (owner === undefined) return null;
  const called = graph.localModuleDirs.find((entry) => entry.dir === owner);
  return { dir: owner, callers: called?.callers ?? [] };
}

// --- module interface introspection ----------------------------------------

export interface ModuleVariable {
  name: string;
  /** the `type` expression as written (`string`, `list(string)`, …), or null. */
  type: string | null;
  description: string | null;
  /** true when the variable has NO `default` (the caller must set it). */
  required: boolean;
}

export interface ModuleOutput {
  name: string;
  description: string | null;
}

export interface ModuleInterface {
  variables: ModuleVariable[];
  outputs: ModuleOutput[];
}

/** collapse every nested `{…}` span (to a fixpoint) so a `default`/`source`
 * etc. token INSIDE an object type or a nested block isn't mistaken for a
 * top-level attribute of the enclosing block. */
function stripNestedBraces(s: string): string {
  let prev: string;
  let cur = s;
  do {
    prev = cur;
    cur = cur.replace(/\{[^{}]*\}/g, " ");
  } while (cur !== prev);
  return cur;
}

/** brace-match the body of the first `<kw> "<name>" {` block at/after `from`. */
function blockBody(
  hcl: string,
  kw: string,
): { name: string; body: string; end: number; line: number }[] {
  const out: { name: string; body: string; end: number; line: number }[] = [];
  const re = new RegExp(`${kw}\\s+"([^"]+)"\\s*\\{`, "g");
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic regex-exec iteration
  while ((m = re.exec(hcl)) !== null) {
    const name = unquoteLabel(m[1]!);
    const braceStart = re.lastIndex - 1;
    let depth = 0;
    let end = -1;
    for (let i = braceStart; i < hcl.length; i++) {
      if (hcl[i] === "{") depth++;
      else if (hcl[i] === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) break;
    out.push({
      name,
      body: hcl.slice(braceStart + 1, end),
      end,
      line: hcl.slice(0, m.index).split("\n").length,
    });
    re.lastIndex = end + 1;
  }
  return out;
}

/**
 * The same parse as {@link parseModuleInterface}, with the 1-based line each
 * block is declared on.
 *
 * Kept separate rather than adding `line` to `ModuleVariable`/`ModuleOutput`,
 * because the line is only meaningful for a SINGLE file: `collectModuleInterface`
 * concatenates a directory's `*.tf` and would hand every consumer a line number
 * that points into a blob that exists nowhere on disk. The rule pack needs a
 * location it can send a reviewer to, so it calls this per file; everyone else
 * wants the interface and calls the other.
 */
export function parseModuleInterfaceSites(hcl: string): {
  variables: (ModuleVariable & { line: number })[];
  outputs: (ModuleOutput & { line: number })[];
} {
  const variables: (ModuleVariable & { line: number })[] = [];
  for (const { name, body, line } of blockBody(hcl, "variable")) {
    // `type = <expr>` up to end-of-line (the expr can contain braces/parens).
    const typeMatch = body.match(/(?:^|\n)\s*type\s*=\s*([^\n]+)/);
    const description = body.match(/(?:^|\n)\s*description\s*=\s*"((?:[^"\\]|\\.)*)"/)?.[1] ?? null;
    // a TOP-LEVEL `default` attribute makes the variable optional. Strip nested
    // `{…}` spans first so an object-type FIELD named `default`
    // (`type = object({ default = string })`) or a `validation {}` block isn't
    // mistaken for the attribute — that would wrongly mark a REQUIRED var optional.
    const hasDefault = /(?:^|\n)\s*default\s*=/.test(stripNestedBraces(body));
    variables.push({
      name,
      type: typeMatch ? typeMatch[1]!.trim() : null,
      description,
      required: !hasDefault,
      line,
    });
  }
  const outputs: (ModuleOutput & { line: number })[] = [];
  for (const { name, body, line } of blockBody(hcl, "output")) {
    const description = body.match(/(?:^|\n)\s*description\s*=\s*"((?:[^"\\]|\\.)*)"/)?.[1] ?? null;
    outputs.push({ name, description, line });
  }
  return { variables, outputs };
}

/**
 * Parse a module's `variable`/`output` blocks into its public interface — the
 * real names, types, descriptions, and which variables are REQUIRED (no
 * `default`). Used so a generated `module` block (or a Terratest/example
 * fixture) sets the module's ACTUAL variables instead of guessed ones. Pure;
 * brace-matched so a nested `type = object({…})` or `validation {…}` doesn't
 * confuse it.
 */
export function parseModuleInterface(hcl: string): ModuleInterface {
  const { variables, outputs } = parseModuleInterfaceSites(hcl);
  return {
    variables: variables.map(({ line: _line, ...v }) => v),
    outputs: outputs.map(({ line: _line, ...o }) => o),
  };
}

/** read a module DIR's `*.tf` (non-recursive — a module is a single dir) and
 * parse its interface. */
export function collectModuleInterface(cwd: string, moduleDir: string): ModuleInterface {
  let text = "";
  let full: string;
  if (moduleDir) {
    // Confine to the workspace so a `..`/absolute moduleDir can't read `*.tf`
    // outside the repo; an escape degrades to an empty interface, not a throw.
    try {
      full = resolveWithinCwd(cwd, moduleDir);
    } catch {
      return { variables: [], outputs: [] };
    }
  } else {
    full = cwd;
  }
  try {
    // sorted: the concatenation stops at a byte cap, so filesystem order decides
    // WHICH files a large module's interface was read from.
    for (const f of readdirSync(full).sort((a, b) => a.localeCompare(b, "en"))) {
      if (!f.endsWith(".tf")) continue;
      if (text.length >= MAX_TF_TOTAL_BYTES) break;
      const t = readTextWithinCwd(cwd, join(full, f));
      if (t !== null) text += `${t}\n`;
    }
  } catch {
    return { variables: [], outputs: [] };
  }
  return parseModuleInterface(text);
}

// --- the tools -------------------------------------------------------------

const ListModulesParams = type({});

export function ListModulesTool(ctx: LocalToolContext) {
  return tool({
    name: "list_modules",
    description:
      "List the modules to PREFER over hand-rolling raw resources. Combines the operator-approved " +
      "`module_catalogue` input (registry modules like `terraform-aws-modules/vpc/aws` or house modules at " +
      "a local path) with `discovered_house_modules` — local modules already used in THIS repo (e.g. " +
      "`modules/cloudwatch_logs`), auto-detected so an existing house module is reused " +
      "with its real interface rather than re-implemented. Includes modules nothing calls yet — an unadopted " +
      "module is usually the standard the repo is converging on. Use a module's exact variable names and pin its " +
      "`version` (a git module's pin is its `?ref=`). When nothing is configured or discovered, fall back to " +
      "a well-maintained public registry module (pinned) or well-formed raw resources.",
    parameters: ListModulesParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const entries = parseModuleCatalogue(ctx.payload.moduleCatalogue);
      // Auto-discover this repo's house modules. Read from `houseModuleDirs`,
      // not the call graph: a module nobody has adopted YET is the one most
      // worth telling the agent about, and it is invisible to the call graph by
      // definition. `callers` is empty for those — which is the signal, not a
      // gap. One definition of "house module" across every consumer.
      const graph = collectModuleGraph(cwd);
      const callersByDir = new Map(graph.localModuleDirs.map((d) => [d.dir, d.callers]));
      const discovered = graph.houseModuleDirs.map((dir) => ({
        name: dir.split("/").pop() ?? dir,
        path: dir,
        callers: callersByDir.get(dir) ?? [],
        exists: moduleDirExists(cwd, dir),
      }));
      log.info(
        `» list_modules: ${entries.length} catalogue module(s), ${discovered.length} discovered house module(s)`,
      );
      return toolOk({
        configured: entries.length > 0,
        modules: entries,
        discovered_house_modules: discovered,
        note:
          entries.length > 0 || discovered.length > 0
            ? "Prefer these modules (exact variable names; pin the version). Reuse a discovered house module with its real interface rather than re-implementing it."
            : "No catalogue or house modules. Prefer a well-maintained public registry module (pinned) or well-formed raw resources.",
      });
    }),
  });
}

const TerraformModuleGraphParams = type({});

export function TerraformModuleGraphTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_module_graph",
    description:
      "Build the repo's module call-graph so a fix lands in the right place. Parses every " +
      '`module "x" { source = … }` block and classifies each source as local / registry / git / remote — or ' +
      "`dynamic` when the source is an expression (a Terraform 1.15 const variable): unresolvable statically, " +
      "so it is reported as such rather than matched against the catalogue or assumed external. " +
      "Returns `local_module_dirs` (each with the caller files that use it) — a concern INSIDE one of these " +
      "dirs should be fixed ONCE at the module source (the fix propagates to every caller), not patched at " +
      "each call site. A concern whose fix would require editing a registry/git/remote module is NOT " +
      "editable in this repo — open an issue naming the upstream module + version instead of attempting it.",
    parameters: TerraformModuleGraphParams,
    execute: execute(async () => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      const graph = collectModuleGraph(cwd);
      log.info(
        `» terraform_module_graph: ${graph.modules.length} module block(s), ` +
          `${graph.localModuleDirs.length} local dir(s), ${graph.externalCount} external`,
      );
      return toolOk({
        modules: graph.modules.map((m) => ({
          name: m.name,
          source: m.source,
          version: m.version,
          subdir: m.subdir,
          kind: m.kind,
          declared_in: m.declaredIn,
        })),
        local_module_dirs: graph.localModuleDirs,
        external_module_count: graph.externalCount,
        // fix shared/depended-on modules BEFORE their dependents so
        // sequenced remediation PRs don't conflict; advisory ordering of the
        // local module dirs (a module others depend on comes first).
        dependency_order: dependencyOrderedModuleDirs(graph),
      });
    }),
  });
}

const TerraformModuleInterfaceParams = type({
  module_dir: type.string.describe(
    "the module's repo-relative dir (e.g. 'modules/cloudwatch_logs' or a discovered house module's path).",
  ),
});

export function TerraformModuleInterfaceTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_module_interface",
    description:
      "Parse a module's PUBLIC INTERFACE — its `variable`s (name, type, description, and whether each is " +
      "REQUIRED, i.e. has no default) and its `output`s — so a `module` block you write (or a Terratest " +
      "scaffold) uses the module's REAL variable names and sets every required input, instead of " +
      "guessing. Point it at a local/house module dir (from `list_modules` / `terraform_module_graph`).",
    parameters: TerraformModuleInterfaceParams,
    execute: execute(async ({ module_dir }) => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      // SECURITY: confine the agent-supplied module dir to the workspace so it
      // can't read `*.tf` files from outside the repo (e.g. '../../etc').
      resolveWithinCwd(cwd, module_dir);
      const iface = collectModuleInterface(cwd, module_dir);
      log.info(
        `» terraform_module_interface(${module_dir}): ${iface.variables.length} var(s), ${iface.outputs.length} output(s)`,
      );
      return {
        ok: true,
        module_dir,
        required_variables: iface.variables.filter((v) => v.required).map((v) => v.name),
        variables: iface.variables,
        outputs: iface.outputs,
      };
    }),
  });
}

/** best-effort existence check used by tests/tools — exported for reuse. */
export function moduleDirExists(cwd: string, dir: string): boolean {
  try {
    const full = join(cwd, dir);
    return existsSync(full) && statSync(full).isDirectory();
  } catch {
    return false;
  }
}
