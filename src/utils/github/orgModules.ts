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
 * **The interface is not read, and the entry says so.** These come back as
 * ordinary external catalogue entries, so `matchCluster` matches them by name
 * keyword and reports `unmapped_attributes: null` / `unmovable_addresses: null`
 * — "not checked". Reading each module's `.tf` shallowly would let them be
 * matched by real signature instead; that needs a wire that can carry a
 * signature, which the catalogue string cannot, so it is deliberately not
 * pretended at here.
 *
 * Runs once per job at the Action layer, where a token exists. The detectors
 * stay pure — `moduleExtraction.ts` sees a catalogue that has already been
 * expanded and never learns this form exists.
 */

import { errorMessage } from "@infraweaver-io/core/errors";
import {
  CATALOGUE_NAME,
  type ModuleCatalogueEntry,
  ORG_SOURCE_PREFIX,
  parseOrgSources,
  tokenizeCatalogue,
} from "#app/mcp/modules";
import { log } from "#app/utils/cli";
import { mapWithConcurrency } from "#app/utils/concurrency";
import type { OctokitWithPlugins } from "#app/utils/github/github";

/** A repo as the enumeration needs to see it. */
export interface OrgRepo {
  name: string;
  topics: string[];
  archived: boolean;
}

/**
 * The GitHub reads this needs, as an injected seam.
 *
 * Two calls, both read-only, so the resolver is exercised with plain fakes and
 * never needs a recorded HTTP fixture. `latestReleaseTag` returns null for a
 * repo with no release — the skip condition above, and the reason it is a
 * nullable return rather than a throw.
 */
export interface OrgModuleDeps {
  listRepos(org: string): Promise<OrgRepo[]>;
  latestReleaseTag(org: string, repo: string): Promise<string | null>;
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
}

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
export async function discoverOrgModules(
  deps: OrgModuleDeps,
  org: string,
): Promise<OrgExpansion> {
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
  return { entries, unpinnable, truncated, unnameable };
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
 */
export async function expandOrgSources(
  raw: string | undefined,
  deps: OrgModuleDeps,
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
    log.info(
      `» module_catalogue: ${ORG_SOURCE_PREFIX}${org} resolved to ${found.entries.length} pinned module(s)`,
    );
    if (found.unpinnable.length > 0) {
      log.warning(
        `module_catalogue: skipped ${found.unpinnable.length} module repo(s) in '${org}' with ` +
          `no release to pin to (${found.unpinnable.join(", ")}). A git source with no ?ref= ` +
          `resolves to whatever the default branch holds today, so these are left out rather ` +
          `than offered unpinned. Cut a release to include them.`,
      );
    }
    if (found.unnameable.length > 0) {
      log.warning(
        `module_catalogue: ${found.unnameable.length} module repo(s) in '${org}' have names the ` +
          `catalogue cannot carry as a \`name=\` prefix (${found.unnameable.join(", ")}) — they ` +
          `are included with a derived name instead.`,
      );
    }
    if (found.truncated.length > 0) {
      log.warning(
        `module_catalogue: '${org}' has more than ${MAX_ORG_MODULES} pinnable module repos; ` +
          `dropped ${found.truncated.join(", ")}. Name the ones you want explicitly instead of ` +
          `relying on the org form.`,
      );
    }
  }

  const all = [...literal, ...discovered];
  return all.length > 0 ? all.join("\n") : undefined;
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
  };
}
