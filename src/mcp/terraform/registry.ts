/**
 * Registry module intelligence — look up a PUBLISHED module's interface and
 * search the public registry for modules to reuse.
 *
 * Complements `./currency.ts` (which answers "is a newer VERSION available?"):
 * this answers "what does this module EXPECT and EXPOSE?" (root inputs/outputs)
 * and "what published modules exist for this need?". It exists so the agent can
 * wire a `module {}` block against a real, published interface — an organisation's
 * own published modules included — instead of guessing variable names.
 *
 * Read-only, public default registry only (private/TFE hosts are rejected, same
 * scope as the currency check), and degrades green on every failure.
 */

import {
  DEFAULT_REGISTRY_BASE_URL,
  fetchRegistryJson,
  isRecord,
  type LookupStatus,
} from "#app/mcp/terraform/currency";

const SEARCH_LIMIT_DEFAULT = 10;
const SEARCH_LIMIT_MAX = 25;

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// --- module detail (interface lookup) ---------------------------------------

export interface ModuleInput {
  name: string;
  type: string | null;
  description: string | null;
  default: string | null;
  required: boolean;
}

export interface ModuleOutput {
  name: string;
  description: string | null;
}

export interface ModuleDetail {
  source: string;
  version: string | null;
  description: string | null;
  verified: boolean;
  downloads: number | null;
  published_at: string | null;
  provider_dependencies: string[];
  inputs: ModuleInput[];
  outputs: ModuleOutput[];
}

function parseInputs(root: unknown): ModuleInput[] {
  if (!isRecord(root) || !Array.isArray(root.inputs)) return [];
  const out: ModuleInput[] = [];
  for (const raw of root.inputs) {
    if (!isRecord(raw) || typeof raw.name !== "string") continue;
    const fallback = asString(raw.default);
    out.push({
      name: raw.name,
      type: asString(raw.type),
      description: asString(raw.description),
      default: fallback,
      // the registry sometimes carries an explicit `required` boolean; when it
      // doesn't, a variable with no default is required.
      required: typeof raw.required === "boolean" ? raw.required : fallback === null,
    });
  }
  return out;
}

function parseOutputs(root: unknown): ModuleOutput[] {
  if (!isRecord(root) || !Array.isArray(root.outputs)) return [];
  const out: ModuleOutput[] = [];
  for (const raw of root.outputs) {
    if (!isRecord(raw) || typeof raw.name !== "string") continue;
    out.push({ name: raw.name, description: asString(raw.description) });
  }
  return out;
}

function parseProviderDependencies(root: unknown): string[] {
  if (!isRecord(root) || !Array.isArray(root.provider_dependencies)) return [];
  const out: string[] = [];
  for (const raw of root.provider_dependencies) {
    if (!isRecord(raw)) continue;
    const name = asString(raw.name);
    if (name === null) continue;
    const namespace = asString(raw.namespace);
    out.push(namespace ? `${namespace}/${name}` : name);
  }
  return out;
}

function parseModuleDetail(body: unknown): ModuleDetail | null {
  if (!isRecord(body)) return null;
  const source = asString(body.source) ?? asString(body.id);
  if (source === null) return null;
  const root = body.root;
  return {
    source,
    version: asString(body.version),
    description: asString(body.description),
    verified: body.verified === true,
    downloads: asNumber(body.downloads),
    published_at: asString(body.published_at),
    provider_dependencies: parseProviderDependencies(root),
    inputs: parseInputs(root),
    outputs: parseOutputs(root),
  };
}

// --- registry resolution (public vs private host) ---------------------------

/** the default public registry host — a bare `namespace/name/provider` (or a
 * `registry.terraform.io/`-prefixed source) resolves here with no auth. */
export const PUBLIC_REGISTRY_HOST = "registry.terraform.io";

/** a module lookup's outcome: the shared `LookupStatus` plus two private-registry
 * policy outcomes the tool surfaces with their own message. */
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

/**
 * Resolve a private registry's module API base via the standard service-discovery
 * document (`GET https://<host>/.well-known/terraform.json` → its `modules.v1`
 * entry). This is how Terraform itself finds the API, so it works for HCP Terraform,
 * Terraform Enterprise, and any protocol-compliant registry regardless of the path
 * they mount it at. Returns null when discovery fails or the host advertises no
 * module API.
 */
async function discoverModulesV1Base(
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
  // `Authorization: Bearer <registry_token>` to the detail fetch against `base`.
  // The allow-list only vetted the DISCOVERY host, so re-validate the resolved
  // base's host is still operator-authorised — otherwise a compromised (but
  // allow-listed) registry could redirect the bearer token to an attacker host.
  // The relative branch is inherently safe (`base` keeps the allow-listed host).
  if (!baseHostAllowed(base, allowedHosts)) return null;
  discoveryCache.set(host, base);
  return base;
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

/** fetch + parse a module's detail from an already-resolved API base
 * (`…/v1/modules` for the public registry, the discovered `modules.v1` for a
 * private one). `token`, when present, authenticates the private call. */
async function fetchModuleDetailFrom(
  base: string,
  path: string,
  opts: { version?: string | undefined; token?: string | undefined },
): Promise<{ status: LookupStatus; module: ModuleDetail | null }> {
  const suffix = opts.version ? `/${encodeURIComponent(opts.version)}` : "";
  const headers = opts.token ? { Authorization: `Bearer ${opts.token}` } : undefined;
  const { status, body } = await fetchRegistryJson(`${base}/${path}${suffix}`, headers);
  if (status !== "ok") return { status, module: null };
  const module = parseModuleDetail(body);
  if (module === null) return { status: "error", module: null };
  return { status: "ok", module };
}

/**
 * Look up a published module's interface. A bare `namespace/name/provider` hits
 * the public default registry (no auth). A host-prefixed `host/namespace/name/
 * provider` targets a PRIVATE registry (HCP Terraform / Terraform Enterprise / any
 * protocol-compliant registry): the host must be in `auth.allowedHosts` AND a token
 * supplied, then the API base is resolved via service discovery and the detail
 * fetched with `Authorization: Bearer …`. Pass `version` to pin the lookup; omit it
 * for the latest.
 */
export async function fetchModuleDetail(
  source: string,
  opts: {
    version?: string | undefined;
    auth?: PrivateRegistryAuth | undefined;
    /** public-base override (tests). */
    baseUrl?: string;
  } = {},
): Promise<{ status: ModuleLookupStatus; module: ModuleDetail | null }> {
  const { host, path } = splitModuleAddress(source);
  if (path === null) return { status: "unsupported_source", module: null };

  // public default registry — no auth.
  if (host === null || host === PUBLIC_REGISTRY_HOST) {
    const base = `${opts.baseUrl ?? DEFAULT_REGISTRY_BASE_URL}/v1/modules`;
    return fetchModuleDetailFrom(base, path, { version: opts.version });
  }

  // private registry — the host must be operator-authorised AND a token supplied.
  if (!opts.auth?.allowedHosts.includes(host)) {
    return { status: "host_not_allowed", module: null };
  }
  if (!opts.auth.token) return { status: "auth_required", module: null };
  const modulesBase = await discoverModulesV1Base(host, opts.auth.token, opts.auth.allowedHosts);
  if (modulesBase === null) return { status: "error", module: null };
  return fetchModuleDetailFrom(modulesBase, path, {
    version: opts.version,
    token: opts.auth.token,
  });
}

// --- module search (discovery) ----------------------------------------------

export interface ModuleSearchResult {
  address: string;
  version: string | null;
  description: string | null;
  downloads: number | null;
  verified: boolean;
}

export interface ModuleSearchQuery {
  query: string;
  namespace?: string | undefined;
  provider?: string | undefined;
  verified?: boolean | undefined;
  limit?: number | undefined;
}

/** build the `namespace/name/provider` address callers feed back into
 * fetchModuleDetail, falling back to the raw (version-suffixed) id. */
function searchResultAddress(raw: Record<string, unknown>): string | null {
  const namespace = asString(raw.namespace);
  const name = asString(raw.name);
  const provider = asString(raw.provider);
  if (namespace && name && provider) return `${namespace}/${name}/${provider}`;
  return asString(raw.id);
}

function parseSearchResults(body: unknown): ModuleSearchResult[] | null {
  if (!isRecord(body) || !Array.isArray(body.modules)) return null;
  const out: ModuleSearchResult[] = [];
  for (const raw of body.modules) {
    if (!isRecord(raw)) continue;
    const address = searchResultAddress(raw);
    if (address === null) continue;
    out.push({
      address,
      version: asString(raw.version),
      description: asString(raw.description),
      downloads: asNumber(raw.downloads),
      verified: raw.verified === true,
    });
  }
  return out;
}

/**
 * GET /v1/modules/search — discover published modules (the organisation's own
 * namespace included) to REUSE instead of writing raw resources. Public default
 * registry only. `limit` is clamped to a small range to keep the result tight.
 */
export async function searchRegistryModules(
  params: ModuleSearchQuery,
  opts: { baseUrl?: string } = {},
): Promise<{ status: LookupStatus; modules: ModuleSearchResult[]; limit: number }> {
  const base = opts.baseUrl ?? DEFAULT_REGISTRY_BASE_URL;
  const limit = Math.min(
    Math.max(1, Math.trunc(params.limit ?? SEARCH_LIMIT_DEFAULT)),
    SEARCH_LIMIT_MAX,
  );
  const url = new URL(`${base}/v1/modules/search`);
  url.searchParams.set("q", params.query);
  url.searchParams.set("limit", String(limit));
  if (params.namespace) url.searchParams.set("namespace", params.namespace);
  if (params.provider) url.searchParams.set("provider", params.provider);
  if (params.verified) url.searchParams.set("verified", "true");
  const { status, body } = await fetchRegistryJson(url.toString());
  if (status !== "ok") return { status, modules: [], limit };
  const modules = parseSearchResults(body);
  if (modules === null) return { status: "error", modules: [], limit };
  return { status: "ok", modules, limit };
}
