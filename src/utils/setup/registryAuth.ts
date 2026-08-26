/**
 * Private Terraform registry credential pass-through (the refactor `b.4` shape).
 *
 * Adopting a third-party module from a PRIVATE registry — HCP Terraform
 * (`app.terraform.io`), Terraform Enterprise, or an org's own registry — needs
 * Terraform/OpenTofu to authenticate to that registry's host when it resolves the
 * module during `init`. The CLI reads a per-host bearer token from the env var
 * `TF_TOKEN_<host>` (its documented convention; equivalent to a `credentials {}`
 * block in the CLI config). The action runs scan/init under a restricted env that
 * strips every `*_TOKEN` so a scanner can't exfiltrate a secret — which also strips
 * any registry token. So an operator-supplied `registry_token` is re-admitted to the
 * terraform subprocess ONLY, per-host and ephemerally, by this module — never written
 * to disk, never a CLI-config file, never the action's own git.
 *
 * Host → env-var encoding follows Terraform's rule: lower-case the host, encode each
 * `.` as `_` and each `-` as `__` (a literal `-` is invalid in an env var name).
 * e.g. `app.terraform.io` → `TF_TOKEN_app_terraform_io`;
 * `private.example-registry.io` → `TF_TOKEN_private_example__registry_io`.
 *
 * This is the registry-protocol counterpart of moduleFetch.ts (which handles the
 * `git::` transport); `resolveModuleCredentialEnv` below merges the two so the
 * scan/verify/plan/equivalence paths treat both credentials identically.
 */
import { resolveModuleFetchEnv } from "#app/utils/setup/moduleFetch";

/** the HCP Terraform / private-registry host a `registry_token` defaults to. */
export const DEFAULT_REGISTRY_HOST = "app.terraform.io";

/**
 * The `TF_TOKEN_<host>` env-var NAME for a registry host, per Terraform's encoding:
 * lower-cased, each `.` → `_`, each `-` → `__`. The two replacements operate on
 * disjoint characters, so order is immaterial. Pure.
 */
export function registryTokenEnvName(host: string): string {
  const encoded = host.trim().toLowerCase().replace(/-/g, "__").replace(/\./g, "_");
  return `TF_TOKEN_${encoded}`;
}

/**
 * Parse the `registry_host` input (newline/comma-separated) into the hosts a
 * registry token authorises. Blank/whitespace entries are dropped and hosts are
 * de-duplicated case-insensitively. Falls back to the HCP host when none is given —
 * the overwhelmingly common private-registry target — so supplying just a token works.
 */
export function registryHosts(raw?: string | undefined): string[] {
  const seen = new Set<string>();
  const hosts: string[] = [];
  for (const part of (raw ?? "").split(/[\n,]/)) {
    const host = part.trim().toLowerCase();
    if (!host || seen.has(host)) continue;
    seen.add(host);
    hosts.push(host);
  }
  return hosts.length > 0 ? hosts : [DEFAULT_REGISTRY_HOST];
}

/**
 * Build the `TF_TOKEN_<host>=<token>` env that authorises `terraform init` to fetch
 * a private-registry module for each host. Pure (token + hosts in, env out) so it is
 * unit-testable without a real terraform. The token only ever lands in a VALUE, never
 * a key. Returns `{}` for a blank token or no usable host.
 */
export function buildRegistryTokenEnv(token: string, hosts: string[]): Record<string, string> {
  const t = token.trim();
  if (!t) return {};
  const env: Record<string, string> = {};
  for (const host of hosts) {
    if (!host.trim()) continue;
    env[registryTokenEnvName(host)] = t;
  }
  return env;
}

/**
 * Resolve the registry-token env for a run, or undefined when no `registry_token`
 * was supplied (the common public-registry/local case). Mirrors
 * `resolveModuleFetchEnv` so the scan/verify/plan/refactor paths treat both
 * credentials identically. The token authorises the hosts named in `registryHost`
 * (default: the HCP host).
 */
export function resolveRegistryTokenEnv(payload: {
  registryToken?: string | undefined;
  registryHost?: string | undefined;
}): Record<string, string> | undefined {
  const token = payload.registryToken?.trim();
  if (!token) return undefined;
  const env = buildRegistryTokenEnv(token, registryHosts(payload.registryHost));
  return Object.keys(env).length > 0 ? env : undefined;
}

/**
 * The full extra-env a terraform subprocess needs to FETCH private modules: the
 * git-transport credential for cross-repo `git::` modules (moduleFetch.ts) merged
 * with the registry-protocol token for private-registry modules (this file). The two
 * key namespaces (`GIT_CONFIG_*` / `GIT_SSH_COMMAND` vs `TF_TOKEN_*`) never collide.
 * Both are scoped to the subprocess and never persisted. Returns undefined when
 * neither is configured (the common public/local-module case). This is the single
 * resolver the scan / verify / plan / equivalence-check paths call so they treat both
 * credentials alike.
 */
export function resolveModuleCredentialEnv(
  payload: {
    moduleFetchToken?: string | undefined;
    moduleFetchSshKey?: string | undefined;
    registryToken?: string | undefined;
    registryHost?: string | undefined;
  },
  opts: { sshKeyDir?: string; writeKey?: (path: string, contents: string) => void } = {},
): Record<string, string> | undefined {
  const env = {
    ...resolveModuleFetchEnv(payload, opts),
    ...resolveRegistryTokenEnv(payload),
  };
  return Object.keys(env).length > 0 ? env : undefined;
}
