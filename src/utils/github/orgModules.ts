/**
 * `org:<name>` — expand a GitHub org into module-catalogue entries.
 *
 * The catalogue names modules one at a time. An org that keeps its Terraform
 * modules as one repo each then has to be transcribed by hand, and the
 * transcription is stale the moment someone publishes a new module — so the
 * operator writes `org:acme` and this resolves it against the org.
 *
 * Two properties are load-bearing, and both are about what the expansion
 * REFUSES to emit:
 *
 * **Every entry is pinned to a release tag.** A `git::` source with no `?ref=`
 * resolves to whatever the default branch holds today, which is the precise
 * thing pinning exists to prevent (`mb-02`, and the reason `RefKind` exists). A
 * module repo with no release is therefore SKIPPED, not emitted unpinned: an
 * unpinnable candidate is a refactor PR that adopts a moving target, and the
 * operator is better served by being told the repo was skipped than by getting
 * a candidate that quietly floats.
 *
 * **The interface is read at the pinned tag, and travels beside the catalogue.**
 * Each emitted module's root `.tf` files are fetched at exactly the `?ref=` its
 * entry pins — the content `terraform init` would fetch for that source — so
 * `matchCluster` can match it by its REAL resource signature, with the G5
 * interface check and the module's own leaf names in `expected_moves`, the same
 * reading an init-fetched git module gets. The catalogue string cannot carry a
 * signature, so the text goes to the caller through a separate map keyed by the
 * entry's verbatim source. A module whose files cannot be read (none at the
 * root, too large, a failed request) is simply absent from that map and falls
 * back to the name-keyword match, reported `null` — "not checked" — as before.
 *
 * This read never reaches the refactor-equivalence ATTRIBUTION walk: that walk
 * reads only what `init` fetched into `.terraform/modules/`, so what a module
 * looked like when it was offered can never stand in for what the pushed tree
 * actually resolves.
 *
 * Runs once per job at the Action layer, where a token exists. The detectors
 * stay pure — `moduleExtraction.ts` sees a catalogue that has already been
 * expanded and never learns this form exists.
 */

import { errorMessage } from "@arkwarden/core/errors";
import {
  CATALOGUE_NAME,
  type ModuleCatalogueEntry,
  ORG_SOURCE_PREFIX,
  parseModuleCatalogue,
  parseOrgSources,
  splitModuleSource,
  tokenizeCatalogue,
} from "#app/scan/index";
import { log } from "#app/utils/cli";
import { mapWithConcurrency } from "#app/utils/concurrency";
import type { OctokitWithPlugins } from "#app/utils/github/github";
import { moduleNamesForLog } from "#app/utils/transcriptDetail";

/** A repo as the enumeration needs to see it. */
export interface OrgRepo {
  name: string;
  topics: string[];
  archived: boolean;
}

/**
 * The GitHub reads this needs, as an injected seam.
 *
 * Three calls, all read-only, so the resolver is exercised with plain fakes and
 * never needs a recorded HTTP fixture. `latestReleaseTag` returns null for a
 * repo with no release — the skip condition above, and the reason it is a
 * nullable return rather than a throw. `readModuleHcl` returns the `*.tf` files
 * of the repo's root (or of `dir`) at `ref`, concatenated in name order, or null
 * when there is nothing it would stand behind as the WHOLE interface.
 */
export interface OrgModuleDeps {
  listRepos(org: string): Promise<OrgRepo[]>;
  latestReleaseTag(org: string, repo: string): Promise<string | null>;
  readModuleHcl(org: string, repo: string, ref: string, dir?: string): Promise<string | null>;
}

/**
 * Repos whose NAME marks them as a module. The community convention is
 * `terraform-<provider>-<name>` (the registry requires it); OpenTofu's mirror
 * of the convention is included because a shop that has migrated keeps the same
 * layout under a different prefix.
 */
const MODULE_REPO_NAME = /^(?:terraform|tofu|opentofu)-[^-]+-.+$/i;

/**
 * Second segments that mark a repo the prefix alone would misread as a module.
 *
 * `terraform-provider-acme` is the OFFICIAL provider convention and shares the
 * module prefix exactly; the rest are the common tooling repos that sit beside
 * a module library. Matched on the second segment only, so a genuine module for
 * one of these providers (`terraform-docs-…` is not one, but `terraform-aws-…`
 * could name anything) is unaffected. A repo carrying an explicit module TOPIC
 * still qualifies — the operator has said what it is.
 */
const NON_MODULE_SEGMENTS: ReadonlySet<string> = new Set([
  "provider",
  "providers",
  "docs",
  "cdk",
  "examples",
  "guides",
  "tooling",
]);

/** Topics that mark a module repo whose name does not follow the convention. */
const MODULE_REPO_TOPICS: ReadonlySet<string> = new Set([
  "terraform-module",
  "terraform-modules",
  "tofu-module",
  "opentofu-module",
]);

/**
 * Cap on how many modules one org contributes.
 *
 * Not a performance guard — a bound on how much unreviewed surface a single
 * catalogue line can introduce. `org:` is one token that can turn into hundreds
 * of candidate sources, and a cap that silently truncated would be worse than
 * no cap, so the resolver reports what it dropped.
 */
export const MAX_ORG_MODULES = 50;

/** Whether a repo is a Terraform module repo: by name convention, or by topic. */
export function isModuleRepo(repo: OrgRepo): boolean {
  if (repo.archived) return false;
  // A topic is the operator saying so outright; it outranks any name reading.
  if (repo.topics.some((t) => MODULE_REPO_TOPICS.has(t.toLowerCase()))) return true;
  if (!MODULE_REPO_NAME.test(repo.name)) return false;
  const segment = repo.name.toLowerCase().split("-")[1];
  return segment !== undefined && !NON_MODULE_SEGMENTS.has(segment);
}

/** What one expansion found, and everything it decided not to emit. */
export interface OrgExpansion {
  entries: ModuleCatalogueEntry[];
  /** module repos skipped for having no release to pin to. */
  unpinnable: string[];
  /** module repos dropped by {@link MAX_ORG_MODULES}. */
  truncated: string[];
  /** repos emitted WITHOUT a `name=` prefix, because their name is not one. */
  unnameable: string[];
  /** emitted entry's verbatim source → its root `.tf` text at the pinned tag. */
  interfaces: Map<string, string>;
  /** emitted repos whose interface could not be read — matched by name only. */
  unreadable: string[];
  /** the first read that FAILED (rather than returning null), for the log line —
   *  one message is enough to tell a permissions problem from a flaky network. */
  firstReadError: string | null;
}

/**
 * Bound on one module's root `.tf`, in bytes, and on how many files make it up.
 *
 * A module's interface is a few KB. Anything past these is generated or hostile,
 * and the read is held in memory for up to {@link MAX_ORG_MODULES} modules per
 * org. Past either bound the module is UNREADABLE, never read in part: a partial
 * read would drop resources and required variables and still look like a
 * signature. The file bound is also a request bound — one installation-token
 * GET per file — and a real module's root is a handful of files.
 */
const MAX_MODULE_HCL_BYTES = 1024 * 1024;
const MAX_MODULE_TF_FILES = 16;

/**
 * How many repos one org is probed for a release.
 *
 * The cap that matters is {@link MAX_ORG_MODULES}, on what gets EMITTED, and it
 * can only be applied after the release lookup — a repo with no release is not
 * a candidate at all. Applying it first let 50 unreleased scratch repos that
 * sort early consume every slot and produce "resolved to 0 pinned module(s)"
 * while the org's real modules sat in the dropped list. This second, looser cap
 * just keeps the request count bounded on a very large org.
 */
const MAX_ORG_PROBES = MAX_ORG_MODULES * 4;

/** Release lookups in flight per org. Read-only GETs against one org. */
const REPO_CONCURRENCY = 8;

/** Orgs expanded in parallel — a catalogue naming several is uncommon. */
const ORG_CONCURRENCY = 4;

/**
 * A tag safe to interpolate into the catalogue string.
 *
 * A git refname may legally contain a comma, and the catalogue splits on commas
 * and newlines: a release tagged `v1,2` would become a `?ref=v1` pin (silently
 * WRONG, which is the supply-chain failure this module exists to prevent) plus a
 * junk `2` entry. Anything outside this set is treated as unpinnable.
 */
const SAFE_TAG = /^[\w./-]+$/;

/**
 * Enumerate one org's module repos as pinned catalogue entries.
 *
 * Sorted by repo name so two runs over an unchanged org produce byte-identical
 * catalogues — the same determinism argument as `matchCluster`'s source
 * tiebreak, one level up: a catalogue that reorders between runs reorders the
 * candidates, and the agent writes a different PR for a repo nobody touched.
 */
export async function discoverOrgModules(deps: OrgModuleDeps, org: string): Promise<OrgExpansion> {
  const repos = (await deps.listRepos(org)).filter(isModuleRepo);
  repos.sort((a, b) => a.name.localeCompare(b.name, "en"));

  const probed = repos.slice(0, MAX_ORG_PROBES);
  const unprobed = repos.slice(MAX_ORG_PROBES).map((r) => r.name);

  // Independent GETs — bounded, not serial. Run serially this was up to 50
  // round trips of dead time inside `buildToolContext`, before the agent starts.
  const tags = await mapWithConcurrency(probed, REPO_CONCURRENCY, async (repo) => ({
    repo,
    tag: await deps.latestReleaseTag(org, repo.name),
  }));

  const pinnable: { name: string; tag: string }[] = [];
  const unpinnable: string[] = [];
  for (const { repo, tag } of tags) {
    // An unsafe tag is unpinnable for the same reason a missing one is: what we
    // could write down would not mean what it says.
    if (!tag || !SAFE_TAG.test(tag)) {
      unpinnable.push(repo.name);
      continue;
    }
    pinnable.push({ name: repo.name, tag });
  }

  const kept = pinnable.slice(0, MAX_ORG_MODULES);
  const truncated = [...pinnable.slice(MAX_ORG_MODULES).map((r) => r.name), ...unprobed];

  const unnameable: string[] = [];
  const entries: ModuleCatalogueEntry[] = kept.map(({ name, tag }) => {
    // A GitHub repo name may hold dots and lead with a digit; a catalogue `name=`
    // prefix may not. Emitting one anyway makes the WHOLE `name=source` string
    // re-parse as the source — a module address no `terraform init` resolves,
    // which survives all the way into a refactor PR. Drop the prefix instead and
    // let `deriveName` name it from the URL.
    if (!CATALOGUE_NAME.test(name)) unnameable.push(name);
    return {
      name,
      source: `git::https://github.com/${org}/${name}.git?ref=${tag}`,
      version: tag,
      kind: "git",
    };
  });

  // Each module's interface at the tag its entry pins. Per-module failures are
  // isolated: a module that cannot be read is still a valid (keyword-matched)
  // candidate, so one bad repo must not cost the org its expansion.
  const read = await mapWithConcurrency(entries, REPO_CONCURRENCY, async (entry, i) => {
    const { name, tag } = kept[i]!;
    try {
      return { entry, hcl: await deps.readModuleHcl(org, name, tag), error: null };
    } catch (error) {
      return { entry, hcl: null, error: errorMessage(error) };
    }
  });
  const interfaces = new Map<string, string>();
  const unreadable: string[] = [];
  let firstReadError: string | null = null;
  for (const { entry, hcl, error } of read) {
    firstReadError ??= error;
    if (hcl === null) unreadable.push(entry.name);
    else interfaces.set(entry.source, hcl);
  }
  return { entries, unpinnable, truncated, unnameable, interfaces, unreadable, firstReadError };
}

/**
 * One catalogue entry, in the `[name=]source` form the catalogue string parses.
 *
 * The prefix is emitted only when the name round-trips through the catalogue's
 * own grammar — see the `unnameable` path in {@link discoverOrgModules}.
 */
function serializeEntry(entry: ModuleCatalogueEntry): string {
  return CATALOGUE_NAME.test(entry.name) ? `${entry.name}=${entry.source}` : entry.source;
}

/**
 * Rewrite a catalogue string, replacing every `org:<name>` with what that org
 * actually holds and leaving every other entry exactly as written.
 *
 * Returns the input unchanged when there is no `org:` token, so the common case
 * costs nothing and makes no request. A failed enumeration is a WARNING, not a
 * run failure: the operator's hand-written entries are still valid, and failing
 * a whole refactor run because one org could not be listed would trade a
 * degraded catalogue for no run at all.
 *
 * `interfaces`, when given, receives every discovered module's root `.tf` text
 * keyed by its verbatim catalogue source — the side channel the catalogue string
 * cannot be (see the module note).
 */
export async function expandOrgSources(
  raw: string | undefined,
  deps: OrgModuleDeps,
  interfaces?: Map<string, string>,
): Promise<string | undefined> {
  const { orgs, malformed } = parseOrgSources(raw);
  for (const bad of malformed) {
    log.warning(
      `module_catalogue: '${bad}' is not a valid ${ORG_SOURCE_PREFIX}<name> entry — a GitHub ` +
        `login is 1–39 characters of letters, digits and hyphens, and cannot start or end with ` +
        `a hyphen. Ignored.`,
    );
  }
  // Nothing to do only when there is no org SYNTAX at all. A catalogue whose
  // only org token was malformed still has to be rewritten: returning it
  // verbatim would leave `org:my_org` in the string every other reader parses,
  // relying on each of them to drop it again.
  if (orgs.length === 0 && malformed.length === 0) return raw;

  // Entries the operator wrote by hand, minus the org directives — kept as
  // WRITTEN rather than re-serialized from `parseModuleCatalogue`, so a source
  // this resolver does not understand survives verbatim instead of being
  // normalized by a round trip it never asked for.
  const literal = tokenizeCatalogue(raw)
    .filter((token) => !token.isOrgDirective)
    .map((token) => token.raw);

  // Orgs are independent reads and each is already error-isolated, so they run
  // together; the results are emitted in `orgs` order so the catalogue (and
  // every candidate ranking downstream of it) stays byte-identical between runs.
  const expansions = await mapWithConcurrency(orgs, ORG_CONCURRENCY, async (org) => {
    try {
      return { org, found: await discoverOrgModules(deps, org) };
    } catch (error) {
      return { org, error };
    }
  });

  const discovered: string[] = [];
  for (const result of expansions) {
    const { org } = result;
    if (!("found" in result)) {
      log.warning(
        `module_catalogue: could not enumerate '${org}' (${errorMessage(result.error)}). ` +
          `Continuing with the catalogue's other entries — a refactor may be offered fewer ` +
          `candidates than the operator configured.`,
      );
      continue;
    }
    const { found } = result;
    discovered.push(...found.entries.map(serializeEntry));
    for (const [source, hcl] of found.interfaces) interfaces?.set(source, hcl);
    log.info(
      `» module_catalogue: ${ORG_SOURCE_PREFIX}${org} resolved to ${found.entries.length} pinned module(s)`,
    );
    if (found.unreadable.length > 0) {
      // every module unreadable is not a module-by-module accident — it is
      // almost always the token (no contents: read on these repos), and it
      // quietly turns the whole org into name-only matches.
      const all = found.unreadable.length === found.entries.length;
      (all ? log.warning : log.info)(
        `${all ? "" : "» "}module_catalogue: could not read the interface of ` +
          `${all ? "ANY" : found.unreadable.length} module(s) in '${org}' at their pinned tag` +
          moduleNamesForLog(...found.unreadable) +
          (found.firstReadError ? ` — first error: ${found.firstReadError}` : "") +
          ` — they are matched by name only, and their interface is reported as not checked.`,
      );
    }
    if (found.unpinnable.length > 0) {
      log.warning(
        `module_catalogue: skipped ${found.unpinnable.length} module repo(s) in '${org}' with ` +
          `no release to pin to${moduleNamesForLog(...found.unpinnable)}. A git source with no ?ref= ` +
          `resolves to whatever the default branch holds today, so these are left out rather ` +
          `than offered unpinned. Cut a release to include them.`,
      );
    }
    if (found.unnameable.length > 0) {
      log.warning(
        `module_catalogue: ${found.unnameable.length} module repo(s) in '${org}' have names the ` +
          `catalogue cannot carry as a \`name=\` prefix${moduleNamesForLog(...found.unnameable)} — they ` +
          `are included with a derived name instead.`,
      );
    }
    if (found.truncated.length > 0) {
      log.warning(
        `module_catalogue: '${org}' has more than ${MAX_ORG_MODULES} pinnable module repos; ` +
          `dropped ${found.truncated.length}${moduleNamesForLog(...found.truncated)}. Name the ones you want explicitly instead of ` +
          `relying on the org form.`,
      );
    }
  }

  const all = [...literal, ...discovered];
  return all.length > 0 ? all.join("\n") : undefined;
}

/** How many hand-written git entries are read, and for how long all of them together may take. */
const MAX_CATALOGUE_GIT_READS = 10;
const CATALOGUE_GIT_CONCURRENCY = 4;
const CATALOGUE_GIT_DEADLINE_MS = 10_000;

/** Where a catalogue's git source is on `serverHost`, or null when it is not there or floats. */
export function gitModuleLocation(
  source: string,
  serverHost: string,
): { owner: string; repo: string; dir: string; ref: string } | null {
  const { base, subdir, ref } = splitModuleSource(source);
  const dir = subdir ?? "";
  if (!ref || !SAFE_TAG.test(ref) || (dir !== "" && !SAFE_TAG.test(dir))) return null;
  if ([ref, dir].some((part) => part.split("/").includes(".."))) return null;
  const address = base.replace(/^git::/, "").replace(/^(?:https:\/\/|ssh:\/\/git@|git@)/, "");
  const host = address.slice(0, serverHost.length).toLowerCase();
  if (host !== serverHost.toLowerCase() || !/^[/:]/.test(address.slice(host.length))) return null;
  const repo = address.slice(host.length + 1).match(/^([A-Za-z0-9-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  if (!repo?.[1] || !repo[2] || /^\.+$/.test(repo[2])) return null;
  return { owner: repo[1], repo: repo[2], dir, ref };
}

/**
 * Read the `.tf` of the git modules the operator named one by one, at the ref each pins, into
 * `interfaces` — what {@link expandOrgSources} does for the ones it discovers.
 *
 * `readers` are tried in order: the run's own token sees this repository's organisation at best,
 * and the one given for fetching modules sees the rest. A module neither can read is reported and
 * left out, so it is listed by name as before. Never throws.
 */
export async function readCatalogueGitHcl(
  catalogue: string | undefined,
  readers: Pick<OrgModuleDeps, "readModuleHcl">[],
  interfaces: Map<string, string>,
  serverHost: string,
  deadlineMs = CATALOGUE_GIT_DEADLINE_MS,
): Promise<void> {
  const wanted = parseModuleCatalogue(catalogue)
    .filter((entry) => entry.kind === "git" && !interfaces.has(entry.source))
    .flatMap((entry) => {
      const at = gitModuleLocation(entry.source, serverHost);
      return at ? [{ entry, at }] : [];
    })
    .slice(0, MAX_CATALOGUE_GIT_READS);
  if (wanted.length === 0) return;
  let late = false;
  const reads = mapWithConcurrency(wanted, CATALOGUE_GIT_CONCURRENCY, async ({ entry, at }) => {
    let failure = "no .tf files that can be read whole";
    for (const reader of readers) {
      if (late) return;
      try {
        const hcl = await reader.readModuleHcl(at.owner, at.repo, at.ref, at.dir);
        if (hcl === null) continue;
        if (!late) interfaces.set(entry.source, hcl);
        return;
      } catch (error) {
        failure = errorMessage(error);
      }
    }
    log.info(
      `» module_catalogue: could not read the interface of a git module${moduleNamesForLog(entry.name)}: ${failure} — ` +
        `it is listed by name only`,
    );
  });
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, deadlineMs);
  });
  await Promise.race([reads, deadline]);
  clearTimeout(timer);
  late = true;
}

/**
 * The production binding: the run's own installation token, already scoped to
 * what the App was granted.
 *
 * `listForOrg` is tried first and falls back to `listForUser` on a 404, because
 * a GitHub login is one namespace — `org:acme` is the operator's word for
 * "acme's repos" and they should not have to know whether that account is an
 * Organization or a User. Any other failure propagates to
 * {@link expandOrgSources}, which degrades the catalogue rather than the run.
 */
export function githubOrgModuleDeps(octokit: OctokitWithPlugins): OrgModuleDeps {
  return {
    async listRepos(org) {
      const fetchAll = async (kind: "org" | "user"): Promise<OrgRepo[]> => {
        const repos =
          kind === "org"
            ? await octokit.paginate(octokit.rest.repos.listForOrg, { org, per_page: 100 })
            : await octokit.paginate(octokit.rest.repos.listForUser, {
                username: org,
                per_page: 100,
              });
        return repos.map((r) => ({
          name: r.name,
          topics: r.topics ?? [],
          archived: r.archived ?? false,
        }));
      };
      try {
        return await fetchAll("org");
      } catch (error) {
        if ((error as { status?: number })?.status === 404) return await fetchAll("user");
        throw error;
      }
    },
    async latestReleaseTag(org, repo) {
      try {
        const release = await octokit.rest.repos.getLatestRelease({ owner: org, repo });
        return release.data.tag_name || null;
      } catch (error) {
        // 404 is the ordinary "no releases yet" answer, and is the caller's
        // skip condition — not an error worth surfacing per repo.
        if ((error as { status?: number })?.status === 404) return null;
        throw error;
      }
    },
    async readModuleHcl(org, repo, ref, dir = "") {
      const listing = await octokit.rest.repos.getContent({ owner: org, repo, path: dir, ref });
      if (!Array.isArray(listing.data)) return null;
      // Regular files only: a symlink's target is not read through the contents
      // API, and a module is ONE directory — nested dirs are other modules.
      // `.tf.json` is half the interface in the other syntax, and this reads HCL
      // only — reading the `.tf` beside it would be a partial read.
      if (listing.data.some((e) => e.name.endsWith(".tf.json"))) return null;
      const files = listing.data
        .filter((e) => e.type === "file" && e.name.endsWith(".tf"))
        .sort((a, b) => a.name.localeCompare(b.name, "en"));
      if (files.length === 0 || files.length > MAX_MODULE_TF_FILES) return null;
      if (files.reduce((sum, f) => sum + f.size, 0) > MAX_MODULE_HCL_BYTES) return null;
      let text = "";
      for (const f of files) {
        const res = await octokit.rest.repos.getContent({
          owner: org,
          repo,
          path: f.path,
          ref,
          mediaType: { format: "raw" },
        });
        // the raw media type returns the file body as a string, not the JSON
        // envelope the response type describes.
        if (typeof res.data !== "string") return null;
        text += `${res.data}\n`;
      }
      return text;
    },
  };
}
