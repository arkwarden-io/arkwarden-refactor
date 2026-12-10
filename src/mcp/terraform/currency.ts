/**
 * Version currency (provider currency / module upgrades).
 *
 * Answers one question the scanners can't: "is a NEWER version available?"
 * tflint checks that versions are *pinned*; nothing we run checks that they're
 * *current*. This module compares the workspace's pinned provider requirements
 * and registry-module pins against the Terraform Registry's published versions.
 *
 * Deliberately NOT a scanner source: results are advisory intelligence the
 * Remediate mode turns into `chore(deps)` upgrade PRs, not `Concern`s — the
 * finding baseline stays scanner-owned.
 *
 * Degrades green everywhere: a per-source lookup failure is reported on that
 * row (`lookup: "error" | "not_found" | "unsupported_source"`, plus
 * `"host_not_allowed" | "auth_required"` for a private-registry module the run
 * never authorised), and only a fully-unreachable registry (every lookup
 * failed) becomes a tool-level skip.
 * Dynamic-source modules (`source = var.x`) can never be looked up, so each
 * gets an `unsupported_source` row plus the report's `unresolvable_count` —
 * never a silent omission.
 */

import {
  coerce,
  findMaxSatisfying,
  getMajor,
  getMinor,
  getPrerelease,
  isLessThan,
  normalize,
  sortReversed,
} from "verkit";
import { collectModuleGraph, splitModuleSource } from "#app/mcp/modules";
import {
  applyReleasePolicy,
  type DatedRelease,
  DEFAULT_RELEASE_POLICY,
  isHashicorpSource,
  type ReleasePolicy,
  type SkippedRelease,
} from "#app/mcp/terraform/releaseHold";
import { collectProviderRequirements } from "#app/mcp/terraform/scanners";

export const DEFAULT_REGISTRY_BASE_URL = "https://registry.terraform.io";
const FETCH_TIMEOUT_MS = 5_000;

// --- constraint parsing (pure) ----------------------------------------------

/** one comparator of a Terraform constraint: `~> 5.0`, `>= 1.2`, `5.1.0`. */
const COMPARATOR_RE = /^(~>|>=|<=|!=|=|>|<)?\s*v?(\d+(?:\.\d+){0,2})$/;

/** pad a 1-3 part version to full semver: `5` → `5.0.0`, `5.1` → `5.1.0`. */
function padVersion(version: string): string {
  const parts = version.split(".");
  while (parts.length < 3) parts.push("0");
  return parts.join(".");
}

/**
 * Convert ONE Terraform version constraint string (comma-separated comparators,
 * AND semantics) into an npm semver range, or null when any comparator is
 * unparseable. `~>` is Terraform's pessimistic operator: the RIGHTMOST given
 * component may float (`~> 5.0` → `>=5.0.0 <6.0.0`, `~> 5.1.2` → `>=5.1.2 <5.2.0`,
 * `~> 5` → `>=5.0.0 <6.0.0`). `!=` comparators have no single-range npm
 * equivalent and are skipped — acceptable here because the result only ranks
 * candidate versions, it never selects what gets installed.
 */
export function terraformConstraintToRange(constraint: string): string | null {
  const parts = constraint
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  const ranges: string[] = [];
  for (const part of parts) {
    const m = part.match(COMPARATOR_RE);
    if (!m) return null;
    const op = m[1] ?? "=";
    const raw = m[2];
    if (raw === undefined) return null;
    if (op === "!=") continue; // see docstring — skipped, never fatal
    const full = padVersion(raw);
    if (op === "~>") {
      const given = raw.split(".").length;
      // bump the component LEFT of the floating one: `~> 5.1.2` floats patch
      // (< 5.2.0); `~> 5.0` and `~> 5` float minor/major-rightmost (< 6.0.0).
      const upper =
        given >= 3 ? `${getMajor(full)}.${getMinor(full) + 1}.0` : `${getMajor(full) + 1}.0.0`;
      ranges.push(`>=${full} <${upper}`);
    } else if (op === "=") {
      ranges.push(full);
    } else {
      ranges.push(`${op}${full}`);
    }
  }
  return ranges.length > 0 ? ranges.join(" ") : null;
}

// --- currency classification (pure) -----------------------------------------

export interface CurrencyVerdict {
  /** newest stable version the registry publishes (null: nothing published). */
  latest: string | null;
  /** newest published version the written constraint admits (null: no
   * constraint, unparseable constraint, or nothing satisfies). */
  newestSatisfying: string | null;
  /** true when the registry has a stable version the constraint does NOT admit
   * — i.e. an upgrade PR is available. Always false without a constraint. */
  outdated: boolean;
  /** how many MAJORs the constraint's best version trails the latest by —
   * >0 signals an interface-risk upgrade that must be `needs-human`. */
  majorsBehind: number;
  /** the newest stable version in the major the constraint already admits,
   * when the constraint does not admit it — the upgrade that crosses no major.
   * An exact pin `3.15.1` with `3.15.2` published is outdated even when the
   * latest release is two majors on; reporting only `latest` hides the one
   * bump that needs nobody's sign-off. Null when there is none. */
  latestInMajor: string | null;
}

/** drop non-semver tokens and prereleases; registries publish plain versions
 * but git refs (`v1.2.0-rc1`, branch names) also land here via module pins.
 * Valid-but-prerelease versions must be dropped BEFORE any coercion — coercing
 * `7.0.0-beta1` would strip the suffix and misreport a beta as stable. */
function stableVersions(available: string[]): string[] {
  const out: string[] = [];
  for (const raw of available) {
    // `normalize` is verkit's `semver.valid`: the canonical string, or null.
    const exact = normalize(raw);
    if (exact !== null) {
      // verkit answers `[]` for a stable version where semver answered
      // `null`, so test emptiness rather than nullness.
      if ((getPrerelease(exact) ?? []).length === 0) out.push(exact);
      continue;
    }
    // verkit's `coerce` answers with a plain `SemVer` record (no `.version`
    // field and no `toString()`), so render it back through `normalize`.
    const coerced = coerce(raw);
    const coercedText = coerced === null ? null : normalize(coerced);
    if (coercedText !== null) out.push(coercedText);
  }
  return out;
}

export function classifyCurrency(params: {
  constraint: string | null;
  available: string[];
}): CurrencyVerdict {
  const versions = stableVersions(params.available);
  const latest = versions.length > 0 ? (sortReversed(versions)[0] ?? null) : null;
  const unknown = { newestSatisfying: null, outdated: false, majorsBehind: 0, latestInMajor: null };
  if (latest === null) return { latest: null, ...unknown };
  if (params.constraint === null) return { latest, ...unknown };
  const range = terraformConstraintToRange(params.constraint);
  if (range === null) return { latest, ...unknown };
  const newestSatisfying = findMaxSatisfying(versions, range);
  const outdated = newestSatisfying === null || isLessThan(newestSatisfying, latest);
  const majorsBehind = newestSatisfying
    ? Math.max(0, getMajor(latest) - getMajor(newestSatisfying))
    : Math.max(0, getMajor(latest));
  const sameMajor = newestSatisfying
    ? sortReversed(versions.filter((v) => getMajor(v) === getMajor(newestSatisfying)))[0]
    : undefined;
  const latestInMajor =
    newestSatisfying && sameMajor && isLessThan(newestSatisfying, sameMajor) ? sameMajor : null;
  return { latest, newestSatisfying, outdated, majorsBehind, latestInMajor };
}

// --- registry lookups (I/O) --------------------------------------------------

export type LookupStatus = "ok" | "not_found" | "error" | "unsupported_source";

/** strip a leading default-registry host; reject other hosts. Provider lookups
 * only — a private PROVIDER registry is out of scope, while a private MODULE
 * registry is resolved by `fetchModuleVersions` via service discovery. */
function normalizeRegistryPath(base: string, expectedSegments: number): string | null {
  const segments = base.split("/").filter(Boolean);
  if (segments.length === expectedSegments + 1 && segments[0]?.includes(".")) {
    if (segments[0] !== "registry.terraform.io") return null;
    segments.shift();
  }
  return segments.length === expectedSegments ? segments.join("/") : null;
}

/**
 * One registry GET that returns parsed JSON or a per-lookup status. Shared by
 * the version-currency lookups here and the registry module-detail/search
 * lookups in `./registry.ts` so every registry call degrades green identically:
 * 404 → `not_found`, network/non-2xx/parse failure → `error`. `headers` carries
 * the `Authorization: Bearer …` token for a private-registry call (public default
 * registry calls pass none).
 */
export async function fetchRegistryJson(
  url: string,
  headers?: Record<string, string>,
): Promise<{ status: LookupStatus; body: unknown }> {
  let response: Response;
  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      ...(headers ? { headers } : {}),
    });
  } catch {
    return { status: "error", body: null };
  }
  if (response.status === 404) return { status: "not_found", body: null };
  if (!response.ok) return { status: "error", body: null };
  try {
    return { status: "ok", body: await response.json() };
  } catch {
    return { status: "error", body: null };
  }
}

async function fetchVersionList(
  url: string,
  extract: (body: unknown) => string[] | null,
  headers?: Record<string, string>,
): Promise<{ status: LookupStatus; versions: string[] }> {
  const { status, body } = await fetchRegistryJson(url, headers);
  if (status !== "ok") return { status, versions: [] };
  const versions = extract(body);
  if (versions === null) return { status: "error", versions: [] };
  return { status: "ok", versions };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** pull `[{version}, …]` out of a `{ …, versions: [...] }` payload. */
function extractVersionsArray(container: unknown): string[] | null {
  if (!isRecord(container) || !Array.isArray(container.versions)) return null;
  const out: string[] = [];
  for (const entry of container.versions) {
    if (isRecord(entry) && typeof entry.version === "string") out.push(entry.version);
  }
  return out;
}

/** GET /v1/providers/{namespace}/{type}/versions — provider release list. */
export async function fetchProviderVersions(
  source: string,
  opts: { baseUrl?: string } = {},
): Promise<{ status: LookupStatus; versions: string[] }> {
  const path = normalizeRegistryPath(source, 2);
  if (path === null) return { status: "unsupported_source", versions: [] };
  const base = opts.baseUrl ?? DEFAULT_REGISTRY_BASE_URL;
  return fetchVersionList(`${base}/v1/providers/${path}/versions`, extractVersionsArray);
}

/**
 * Publish times per version, from the registry's v2 API (the v1 version lists carry none).
 * Public registry only: a private registry has no such endpoint we may call with the module
 * token, and its releases are not what the HashiCorp hold is about. A failure is a status, never
 * a throw — the caller decides what an unknown date means (see `releaseHold.ts`).
 */
async function fetchReleaseDates(
  url: string,
  includedType: "provider-versions" | "module-versions",
): Promise<{ status: LookupStatus; dates: Map<string, string> }> {
  const { status, body } = await fetchRegistryJson(url);
  if (status !== "ok") return { status, dates: new Map() };
  if (!isRecord(body) || !Array.isArray(body.included))
    return { status: "error", dates: new Map() };
  const dates = new Map<string, string>();
  for (const entry of body.included) {
    if (!isRecord(entry) || entry.type !== includedType || !isRecord(entry.attributes)) continue;
    const { version } = entry.attributes;
    const published = entry.attributes["published-at"];
    if (typeof version === "string" && typeof published === "string") dates.set(version, published);
  }
  return { status: "ok", dates };
}

/** GET /v2/providers/{namespace}/{type}?include=provider-versions — publish time per release. */
export async function fetchProviderReleaseDates(
  source: string,
  opts: { baseUrl?: string } = {},
): Promise<{ status: LookupStatus; dates: Map<string, string> }> {
  const path = normalizeRegistryPath(source, 2);
  if (path === null) return { status: "unsupported_source", dates: new Map() };
  const base = opts.baseUrl ?? DEFAULT_REGISTRY_BASE_URL;
  return fetchReleaseDates(
    `${base}/v2/providers/${path}?include=provider-versions`,
    "provider-versions",
  );
}

/** GET /v2/modules/{namespace}/{name}/{provider}?include=module-versions — public registry only. */
export async function fetchModuleReleaseDates(
  sourceBase: string,
  opts: { baseUrl?: string } = {},
): Promise<{ status: LookupStatus; dates: Map<string, string> }> {
  const { host, path } = splitModuleAddress(sourceBase);
  if (path === null || (host !== null && host !== PUBLIC_REGISTRY_HOST)) {
    return { status: "unsupported_source", dates: new Map() };
  }
  const base = opts.baseUrl ?? DEFAULT_REGISTRY_BASE_URL;
  return fetchReleaseDates(`${base}/v2/modules/${path}?include=module-versions`, "module-versions");
}

// --- module registry resolution (public vs private host) ---------------------

/** the default public registry host — a bare `namespace/name/provider` (or a
 * `registry.terraform.io/`-prefixed source) resolves here with no auth. */
export const PUBLIC_REGISTRY_HOST = "registry.terraform.io";

/** a module lookup's outcome: the shared `LookupStatus` plus two private-registry
 * policy outcomes the tools surface with their own message. */
export type ModuleLookupStatus = LookupStatus | "host_not_allowed" | "auth_required";

/**
 * Split a module source into its optional registry `host` and the
 * `namespace/name/provider` path. A host-prefixed source
 * (`app.terraform.io/acme/vpc/aws`) targets a PRIVATE registry; a bare
 * `namespace/name/provider` targets the public default registry (host === null).
 * `path` is null when the source isn't a valid module address (the detected host,
 * if any, is still returned for the caller's error message).
 */
export function splitModuleAddress(source: string): { host: string | null; path: string | null } {
  const segments = source.split("/").filter(Boolean);
  const first = segments[0];
  const host = first?.includes(".") ? first.toLowerCase() : null;
  // every segment is a plain name: `..`, `.`, an encoded slash or a query would let the address
  // walk to another endpoint of the registry it is joined onto, with the token it carries
  if (!segments.every((s) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s))) {
    return { host, path: null };
  }
  if (segments.length === 4 && host !== null) {
    return { host, path: segments.slice(1).join("/") };
  }
  if (segments.length === 3) return { host: null, path: segments.join("/") };
  return { host, path: null };
}

export interface PrivateRegistryAuth {
  /** the host(s) `token` authorises — a private source's host must be one of them.
   * This is the security boundary: the agent names the source, but we only ever
   * send the token to a host the operator allow-listed via `registry_host`. */
  allowedHosts: string[];
  /** the bearer token, or undefined when the run supplied no `registry_token`. */
  token: string | undefined;
}

/** discovered `modules.v1` API base per private host (a run hits the same registry
 * repeatedly). Successful resolutions only — a transient failure must not poison
 * the run. Cleared between tests via `_clearModuleDiscoveryCache`. */
const discoveryCache = new Map<string, string>();

/** test seam: drop the per-host discovery cache. */
export function _clearModuleDiscoveryCache(): void {
  discoveryCache.clear();
}

/** true when `base`'s hostname is in `allowedHosts` (lowercased, as `allowedHosts`
 * entries and `splitModuleAddress` hosts are). A base that fails to parse is denied. */
function baseHostAllowed(base: string, allowedHosts: string[]): boolean {
  try {
    return allowedHosts.includes(new URL(base).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Resolve a private registry's module API base via the standard service-discovery
 * document (`GET https://<host>/.well-known/terraform.json` → its `modules.v1`
 * entry). This is how Terraform itself finds the API, so it works for HCP Terraform,
 * Terraform Enterprise, and any protocol-compliant registry regardless of the path
 * they mount it at. Returns null when discovery fails or the host advertises no
 * module API.
 */
export async function discoverModulesV1Base(
  host: string,
  token: string,
  allowedHosts: string[],
): Promise<string | null> {
  const cached = discoveryCache.get(host);
  if (cached !== undefined) return cached;
  const { status, body } = await fetchRegistryJson(`https://${host}/.well-known/terraform.json`, {
    Authorization: `Bearer ${token}`,
  });
  if (status !== "ok" || !isRecord(body) || typeof body["modules.v1"] !== "string") return null;
  const modulesPath = body["modules.v1"].replace(/\/$/, "");
  const base = modulesPath.startsWith("http") ? modulesPath : `https://${host}${modulesPath}`;
  // SECURITY: `modules.v1` may be an ABSOLUTE url on ANY host, and we attach
  // `Authorization: Bearer <registry_token>` to every call against `base`.
  // The allow-list only vetted the DISCOVERY host, so re-validate the resolved
  // base's host is still operator-authorised — otherwise a compromised (but
  // allow-listed) registry could redirect the bearer token to an attacker host.
  // The relative branch is inherently safe (`base` keeps the allow-listed host).
  if (!baseHostAllowed(base, allowedHosts)) return null;
  discoveryCache.set(host, base);
  return base;
}

/** GET {base}/{namespace}/{name}/{provider}/versions from an already-resolved API
 * base (`…/v1/modules` for the public registry, the discovered `modules.v1` for a
 * private one). The response nests per-module records; the first is the requested
 * module, the rest are dependency records we don't want. `token`, when present,
 * authenticates the private call. */
async function fetchModuleVersionsFrom(
  base: string,
  path: string,
  token?: string | undefined,
): Promise<{ status: LookupStatus; versions: string[] }> {
  return fetchVersionList(
    `${base}/${path}/versions`,
    (body) => {
      if (!isRecord(body) || !Array.isArray(body.modules)) return null;
      return extractVersionsArray(body.modules[0]);
    },
    token ? { Authorization: `Bearer ${token}` } : undefined,
  );
}

/**
 * Registry-module release list. A bare `namespace/name/provider` hits the public
 * default registry (no auth). A host-prefixed `host/namespace/name/provider`
 * targets a PRIVATE registry (HCP Terraform / Terraform Enterprise / Artifactory /
 * Nexus / any protocol-compliant host): the host must be in `auth.allowedHosts`
 * AND a token supplied, then the API base is resolved via service discovery and
 * the version list fetched with `Authorization: Bearer …`. An unauthorised host
 * gets `host_not_allowed` / `auth_required` on its row, never a silent success.
 */
export async function fetchModuleVersions(
  sourceBase: string,
  opts: { baseUrl?: string; auth?: PrivateRegistryAuth | undefined } = {},
): Promise<{ status: ModuleLookupStatus; versions: string[] }> {
  const { host, path } = splitModuleAddress(sourceBase);
  if (path === null) return { status: "unsupported_source", versions: [] };

  // public default registry — no auth.
  if (host === null || host === PUBLIC_REGISTRY_HOST) {
    const base = `${opts.baseUrl ?? DEFAULT_REGISTRY_BASE_URL}/v1/modules`;
    return fetchModuleVersionsFrom(base, path);
  }

  // private registry — the host must be operator-authorised AND a token supplied.
  if (!opts.auth?.allowedHosts.includes(host)) {
    return { status: "host_not_allowed", versions: [] };
  }
  if (!opts.auth.token) return { status: "auth_required", versions: [] };
  const modulesBase = await discoverModulesV1Base(host, opts.auth.token, opts.auth.allowedHosts);
  if (modulesBase === null) return { status: "error", versions: [] };
  return fetchModuleVersionsFrom(modulesBase, path, opts.auth.token);
}

// --- workspace report (orchestration) ----------------------------------------

/** the newest releases a row skipped, listed in full only up to this many. */
const SKIPPED_ROWS_SHOWN = 5;

interface HeldReleaseFields {
  /** releases the release hold or the minimum release age kept out of `latest` (newest
   * first, capped). Absent when nothing was skipped. */
  skipped_releases?: SkippedRelease[];
  /** the written constraint admits only releases that were skipped: the pin is on a held
   * release, so it is not "outdated" and a downgrade is not proposed here. */
  pinned_to_held_release?: true;
}

interface ProviderCurrencyRow extends HeldReleaseFields {
  name: string;
  source: string;
  constraint: string | null;
  latest: string | null;
  newest_satisfying: string | null;
  /** see {@link CurrencyVerdict.latestInMajor}. */
  latest_in_major: string | null;
  outdated: boolean;
  majors_behind: number;
  lookup: LookupStatus;
}

interface ModuleCurrencyRow extends HeldReleaseFields {
  name: string;
  source: string;
  version: string | null;
  latest: string | null;
  newest_satisfying: string | null;
  /** see {@link CurrencyVerdict.latestInMajor}. */
  latest_in_major: string | null;
  outdated: boolean;
  majors_behind: number;
  /** registry module with no `version` attribute — pin it (to `latest`). */
  unpinned: boolean;
  lookup: ModuleLookupStatus;
  declared_in: string;
}

export interface CurrencyReport {
  providers: ProviderCurrencyRow[];
  modules: ModuleCurrencyRow[];
  outdated_count: number;
  unpinned_count: number;
  lookups_attempted: number;
  lookups_failed: number;
  /** releases kept out of every row's `latest` by the release hold / minimum age. */
  skipped_release_count: number;
  /** dynamic-source modules (`source = var.x`) — present as rows with
   * `lookup: "unsupported_source"`, never silently dropped, and never counted
   * as attempted lookups (no registry call can be made for them). */
  unresolvable_count: number;
}

/** bare `aws` in a legacy required_providers block means `hashicorp/aws`. */
function providerSource(name: string, source: string | null): string {
  return source ?? `hashicorp/${name}`;
}

/** the versions a run may offer, and the ones it kept out (newest first, with the reason). */
function gateReleases(params: {
  source: string;
  versions: string[];
  dates: Map<string, string>;
  policy: ReleasePolicy;
  now: Date;
}): { versions: string[]; skipped: SkippedRelease[] } {
  const releases: DatedRelease[] = params.versions.map((version) => ({
    version,
    publishedAt: params.dates.get(version) ?? null,
  }));
  const { allowed, skipped } = applyReleasePolicy({
    source: params.source,
    releases,
    policy: params.policy,
    now: params.now,
  });
  // a prerelease is never offered anyway; listing it as "skipped" would only be noise
  const stableSkipped = skipped.filter(
    (s) => (getPrerelease(normalize(s.version) ?? "") ?? []).length === 0,
  );
  const order = new Map(sortReversed(stableSkipped.map((s) => s.version)).map((v, i) => [v, i]));
  stableSkipped.sort((a, b) => (order.get(a.version) ?? 0) - (order.get(b.version) ?? 0));
  return { versions: allowed, skipped: stableSkipped };
}

function heldFields(
  skipped: SkippedRelease[],
  constraint: string | null,
  admittedAllowed: string | null,
): HeldReleaseFields & { pinnedToHeld: boolean } {
  if (skipped.length === 0) return { pinnedToHeld: false };
  // pinned to a held release = the constraint admits one but no release we may offer
  const admitsSkipped =
    constraint !== null &&
    admittedAllowed === null &&
    classifyCurrency({ constraint, available: skipped.map((s) => s.version) }).newestSatisfying !==
      null;
  return {
    skipped_releases: skipped.slice(0, SKIPPED_ROWS_SHOWN),
    ...(admitsSkipped ? { pinned_to_held_release: true as const } : {}),
    pinnedToHeld: admitsSkipped,
  };
}

export async function checkVersionCurrency(
  cwd: string,
  opts: {
    baseUrl?: string;
    auth?: PrivateRegistryAuth | undefined;
    /** which releases may be offered; defaults to the HashiCorp hold plus a 7 day minimum age. */
    releasePolicy?: ReleasePolicy | undefined;
    /** the clock the minimum release age is measured against (tests pin it). */
    now?: Date | undefined;
  } = {},
): Promise<CurrencyReport> {
  const policy = opts.releasePolicy ?? DEFAULT_RELEASE_POLICY;
  const now = opts.now ?? new Date();
  // dates cost a second lookup per source, so ask only where a rule could use them
  const needsDates = (source: string) =>
    policy.minAgeDays > 0 || (policy.hashicorpHold && isHashicorpSource(source));
  const noDates = Promise.resolve({
    status: "error" as LookupStatus,
    dates: new Map<string, string>(),
  });
  const providerReqs = collectProviderRequirements(cwd);
  const graphModules = collectModuleGraph(cwd).modules;
  const registryModules = graphModules.filter((m) => m.kind === "registry");
  // a dynamic `source = var.x` cannot be looked up, but omitting it entirely
  // would report a workspace as fully checked (or as having no modules at all)
  // when modules were found and discarded — it gets an explicit row instead.
  const dynamicModules = graphModules.filter((m) => m.kind === "dynamic");

  // one lookup per distinct source — a workspace redeclaring `hashicorp/aws`
  // in every root must not turn into N identical registry calls.
  const providerLookups = new Map<string, Promise<{ status: LookupStatus; versions: string[] }>>();
  const providerDates = new Map<string, ReturnType<typeof fetchProviderReleaseDates>>();
  for (const req of providerReqs) {
    const source = providerSource(req.name, req.source);
    if (!providerLookups.has(source)) {
      providerLookups.set(source, fetchProviderVersions(source, opts));
      providerDates.set(
        source,
        needsDates(source) ? fetchProviderReleaseDates(source, opts) : noDates,
      );
    }
  }
  const moduleLookups = new Map<
    string,
    Promise<{ status: ModuleLookupStatus; versions: string[] }>
  >();
  const moduleDates = new Map<string, ReturnType<typeof fetchModuleReleaseDates>>();
  for (const mod of registryModules) {
    const base = splitModuleSource(mod.source).base;
    if (!moduleLookups.has(base)) {
      moduleLookups.set(base, fetchModuleVersions(base, opts));
      moduleDates.set(base, needsDates(base) ? fetchModuleReleaseDates(base, opts) : noDates);
    }
  }
  // resolve every lookup up front so the row loops below read settled results
  // (and so a missing map entry can degrade to an error row, not a crash).
  const noLookup = { status: "error" as LookupStatus, versions: [] as string[] };
  const providerResults = new Map(
    await Promise.all([...providerLookups].map(async ([source, p]) => [source, await p] as const)),
  );
  const moduleResults = new Map(
    await Promise.all([...moduleLookups].map(async ([base, p]) => [base, await p] as const)),
  );
  const providerDateResults = new Map(
    await Promise.all([...providerDates].map(async ([k, p]) => [k, (await p).dates] as const)),
  );
  const moduleDateResults = new Map(
    await Promise.all([...moduleDates].map(async ([k, p]) => [k, (await p).dates] as const)),
  );
  let skippedReleaseCount = 0;

  const providers: ProviderCurrencyRow[] = [];
  for (const req of providerReqs) {
    const source = providerSource(req.name, req.source);
    const result = providerResults.get(source) ?? noLookup;
    const gated = gateReleases({
      source,
      versions: result.versions,
      dates: providerDateResults.get(source) ?? new Map(),
      policy,
      now,
    });
    skippedReleaseCount += gated.skipped.length;
    const verdict = classifyCurrency({ constraint: req.version, available: gated.versions });
    const held = heldFields(gated.skipped, req.version, verdict.newestSatisfying);
    providers.push({
      name: req.name,
      source,
      constraint: req.version,
      latest: verdict.latest,
      newest_satisfying: verdict.newestSatisfying,
      latest_in_major: verdict.latestInMajor,
      outdated: result.status === "ok" && verdict.outdated && !held.pinnedToHeld,
      majors_behind: result.status === "ok" && !held.pinnedToHeld ? verdict.majorsBehind : 0,
      lookup: result.status,
      ...(held.skipped_releases ? { skipped_releases: held.skipped_releases } : {}),
      ...(held.pinned_to_held_release ? { pinned_to_held_release: true as const } : {}),
    });
  }

  const modules: ModuleCurrencyRow[] = [];
  for (const mod of registryModules) {
    const base = splitModuleSource(mod.source).base;
    const result = moduleResults.get(base) ?? noLookup;
    const gated = gateReleases({
      source: base,
      versions: result.versions,
      dates: moduleDateResults.get(base) ?? new Map(),
      policy,
      now,
    });
    skippedReleaseCount += gated.skipped.length;
    const verdict = classifyCurrency({ constraint: mod.version, available: gated.versions });
    const held = heldFields(gated.skipped, mod.version, verdict.newestSatisfying);
    modules.push({
      name: mod.name,
      source: mod.source,
      version: mod.version,
      latest: verdict.latest,
      newest_satisfying: verdict.newestSatisfying,
      latest_in_major: verdict.latestInMajor,
      outdated: result.status === "ok" && verdict.outdated && !held.pinnedToHeld,
      majors_behind: result.status === "ok" && !held.pinnedToHeld ? verdict.majorsBehind : 0,
      unpinned: mod.version === null,
      lookup: result.status,
      declared_in: mod.declaredIn,
      ...(held.skipped_releases ? { skipped_releases: held.skipped_releases } : {}),
      ...(held.pinned_to_held_release ? { pinned_to_held_release: true as const } : {}),
    });
  }

  // real lookups end here — the counters below must not see the dynamic rows,
  // or "every lookup failed" (the registry-unreachable skip) would never be
  // reachable in a workspace that also declares a dynamic module.
  const lookupsAttempted = providers.length + modules.length;
  const failed = [...providers, ...modules].filter(
    (row) => row.lookup === "error" || row.lookup === "not_found",
  ).length;

  for (const mod of dynamicModules) {
    modules.push({
      name: mod.name,
      source: mod.source,
      version: mod.version,
      latest: null,
      newest_satisfying: null,
      latest_in_major: null,
      outdated: false,
      majors_behind: 0,
      // `unpinned` means "pin it to latest" — advice that cannot apply to a
      // source that resolves to nothing; the row's lookup status carries why.
      unpinned: false,
      lookup: "unsupported_source",
      declared_in: mod.declaredIn,
    });
  }

  return {
    providers,
    modules,
    outdated_count: [...providers, ...modules].filter((r) => r.outdated).length,
    unpinned_count: modules.filter((m) => m.unpinned).length,
    lookups_attempted: lookupsAttempted,
    lookups_failed: failed,
    skipped_release_count: skippedReleaseCount,
    unresolvable_count: dynamicModules.length,
  };
}
