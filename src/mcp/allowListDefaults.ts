/**
 * What the sandboxed shell may reach, and how a repo changes it (SEC-06): the default
 * allow-list and the reading of the two `.arkwarden.yml` keys that adjust it. The syntax of an
 * entry and the policy type are the sandbox's (`@arkwarden/sandbox/allowList`); the hosts, and
 * which of them a file cannot put back, are this product's. Free of the run's logging and of
 * the proxy, so the docs generator and the config resolver can read it. The mechanism that
 * enforces it is the sandbox's `network.ts` and `egressProxy.ts`, which `sandboxHost.ts` binds
 * to this list.
 */
import { parseShellNetworkHosts, type ShellNetworkPolicy } from "@arkwarden/sandbox/allowList";

/**
 * the registries the shell reaches by default: the Python wheel host and the Terraform / OpenTofu
 * registries. `registry.npmjs.org` is not one, nor is its alias `registry.yarnpkg.com` (`yarn publish`
 * uses it): a repo that installs from npm or yarn adds the one it needs. `pypi.org` is not one either
 * (see `WITHHELD_SHELL_NETWORK_HOSTS`).
 */
const NON_GITHUB_SHELL_NETWORK_HOSTS: readonly string[] = [
  "files.pythonhosted.org",
  "registry.terraform.io",
  "releases.hashicorp.com",
  "registry.opentofu.org",
];

/**
 * the GitHub hosts of the defaults: the shell gets all of them, the engine's Terraform only what
 * its tree names. They are the read-only download hosts. `github.com` is not one (`git push`
 * and the web write endpoints take any token the attacker supplies), nor is `api.github.com`
 * (comments, issues, gists): see `WITHHELD_SHELL_NETWORK_HOSTS` and `shell_network_allow`.
 */
export const GITHUB_SHELL_NETWORK_HOSTS: readonly string[] = [
  "codeload.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
];

/**
 * Hosts that are NOT in the defaults because text injected into the agent could steer the shell to
 * write to them with a token the attacker supplies: `github.com` (`git push` of the checkout) and
 * `pypi.org` (a package publish). A workflow puts one back with the `shell_network_restore` action
 * input; `.arkwarden.yml` cannot, so an entry naming one in `shell_network_allow` is ignored.
 */
export const WITHHELD_SHELL_NETWORK_HOSTS: readonly string[] = ["github.com", "pypi.org"];

/**
 * Hosts the shell may reach with no configuration: what the package managers and
 * Terraform / OpenTofu need to install and `init`. Exact hostnames, or `*.host`
 * for every subdomain of host.
 *
 *  - npm and yarn: neither registry is a default. `registry.npmjs.org` takes
 *    publishes with any token, and `registry.yarnpkg.com` is the same registry under
 *    another name; a repo that installs with npm, yarn or pnpm, or has corepack
 *    fetch pnpm, adds the host with `shell_network_allow`.
 *  - pip: the file host its wheels come from. The index, `pypi.org`, is withheld
 *    (`WITHHELD_SHELL_NETWORK_HOSTS`), so a `pip install` needs the workflow's `shell_network_restore`.
 *  - Terraform / OpenTofu: service discovery and the provider listing
 *    (`registry.*`) and the HashiCorp provider binaries (`releases.hashicorp.com`).
 *  - GitHub (`GITHUB_SHELL_NETWORK_HOSTS`): the archive and release-asset download hosts, for
 *    what the shell's own tools fetch. `github.com` (a `git push` goes there) and `api.github.com`
 *    are NOT defaults: `github.com` comes back only with the workflow's `shell_network_restore`,
 *    the REST API with `shell_network_allow`. `terraform init` still reaches `github.com` where
 *    the tree's own module sources and providers name it (`terraform/egressHosts.ts`).
 *
 * Every one of these is read-only to an unauthenticated client, and the shell's
 * environment carries no GitHub or registry token (`shellEnv`). That limits what
 * the allow-list can be used for; it does NOT make the hosts incapable of taking
 * data. An allow-list limits destinations, not what is done at them: an
 * authenticated upload to an allowed service (a `git push`, a PyPI publish, or
 * an opted-in GitHub API write or `npm` publish) would still go through with a token the agent
 * obtained, so the shell is never given one.
 *
 * THE ENGINE'S TERRAFORM DOES NOT GET THE GITHUB HOSTS BY DEFAULT. `init` and
 * `plan` run `*.tf` the agent wrote, with the cloud credentials of a plan in the
 * environment, and a token the attacker supplies (carried in injected issue or
 * PR text) needs no token from the shell to write to `api.github.com`. So `init` gets
 * only the GitHub hosts the tree's own `module` sources and providers name (see
 * `terraform/egressHosts.ts`), and never `api.github.com`, and `plan` gets no GitHub
 * host at all; a host the repo itself lists in `shell_network_allow` stays allowed for
 * the shell and for `init`.
 *
 * A host that accepts anonymous writes (a paste site, a public bucket) is never
 * a default. Neither is the Go module proxy (`proxy.golang.org`,
 * `sum.golang.org`): it fetches ANY module path from ANY origin on a client's
 * behalf, so a module path can carry data out to a server the repo does not
 * control. A repo that runs Go or Terratest adds those two hosts itself, with
 * `shell_network_allow`.
 */
export const DEFAULT_SHELL_NETWORK_HOSTS: readonly string[] = [
  ...NON_GITHUB_SHELL_NETWORK_HOSTS,
  ...GITHUB_SHELL_NETWORK_HOSTS,
];

/** the allow-list as it is until a run configures it: the defaults only. */
export function defaultShellNetworkPolicy(): ShellNetworkPolicy {
  return { mode: "allowlist", hosts: [...DEFAULT_SHELL_NETWORK_HOSTS], extra: [] };
}

/**
 * Resolve the repo settings and the workflow's `shell_network_restore` input into a policy, plus
 * the warnings to log. An unusable `shell_network` keeps the restrictive default: a typo must
 * not open the network. A withheld host is put back only by `restoreRaw` (the action input);
 * naming one in `hostsRaw` (the file) is ignored with a warning, and `restoreRaw` takes no
 * other host.
 */
export function resolveShellNetwork(
  hostsRaw: string | undefined,
  modeRaw: string | undefined,
  restoreRaw?: string,
): { policy: ShellNetworkPolicy; warnings: string[] } {
  const warnings: string[] = [];
  const parsed = parseShellNetworkHosts(hostsRaw);
  const { ignored } = parsed;
  const hosts = parsed.hosts.filter((host) => {
    if (!WITHHELD_SHELL_NETWORK_HOSTS.includes(host)) return true;
    warnings.push(
      `shell_network_allow: "${host}" is withheld from the shell by default and is put back only by the shell_network_restore input of the workflow, not by a file in the checkout — ignored`,
    );
    return false;
  });
  const restored: string[] = [];
  const restore = parseShellNetworkHosts(restoreRaw);
  for (const entry of restore.ignored) {
    warnings.push(
      `shell_network_restore: "${entry}" is not a hostname or *.hostname (no scheme, port or path; not an IP) — ignored`,
    );
  }
  for (const host of restore.hosts) {
    if (WITHHELD_SHELL_NETWORK_HOSTS.includes(host)) restored.push(host);
    else {
      warnings.push(
        `shell_network_restore: "${host}" is not one of ${WITHHELD_SHELL_NETWORK_HOSTS.join(", ")} — ignored (other hosts go in shell_network_allow)`,
      );
    }
  }
  for (const entry of ignored) {
    warnings.push(
      `shell_network_allow: "${entry}" is not a hostname or *.hostname (no scheme, port or path; not an IP) — ignored`,
    );
  }
  let mode: ShellNetworkPolicy["mode"] = "allowlist";
  const text = modeRaw?.trim().toLowerCase();
  if (text === "open") mode = "open";
  else if (text && text !== "allowlist") {
    warnings.push(
      `shell_network: "${modeRaw?.trim()}" is not "allowlist" or "open" — using allowlist`,
    );
  }
  const merged = [...DEFAULT_SHELL_NETWORK_HOSTS];
  const extra = [...restored, ...hosts];
  for (const host of extra) if (!merged.includes(host)) merged.push(host);
  return { policy: { mode, hosts: merged, extra }, warnings };
}
