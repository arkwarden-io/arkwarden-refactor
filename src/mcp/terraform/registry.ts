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
  normalizeRegistryPath,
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

/**
 * GET /v1/modules/{namespace}/{name}/{provider}[/{version}] — a published
 * module's interface. `source` is the registry address `namespace/name/provider`
 * (a leading `registry.terraform.io/` host is accepted; other hosts are
 * rejected). Pass `version` to pin the lookup; omit it for the latest.
 */
export async function fetchModuleDetail(
  source: string,
  opts: { version?: string | undefined; baseUrl?: string } = {},
): Promise<{ status: LookupStatus; module: ModuleDetail | null }> {
  const path = normalizeRegistryPath(source, 3);
  if (path === null) return { status: "unsupported_source", module: null };
  const base = opts.baseUrl ?? DEFAULT_REGISTRY_BASE_URL;
  const suffix = opts.version ? `/${encodeURIComponent(opts.version)}` : "";
  const { status, body } = await fetchRegistryJson(`${base}/v1/modules/${path}${suffix}`);
  if (status !== "ok") return { status, module: null };
  const module = parseModuleDetail(body);
  if (module === null) return { status: "error", module: null };
  return { status: "ok", module };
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
