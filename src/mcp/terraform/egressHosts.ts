import { posix } from "node:path";
import type { ShellNetworkPolicy } from "@arkwarden/sandbox/allowList";
import { GITHUB_SHELL_NETWORK_HOSTS } from "#app/mcp/allowListDefaults";
import { parseModuleBlocks, splitModuleSource } from "#app/mcp/modules";
import { matchBraceBody } from "#app/mcp/terraform/hcl";
import { configFilesIn, localModuleClosure } from "#app/mcp/terraform/localModules";
import { TreeSnapshot } from "#app/mcp/treeSnapshot";

/**
 * The network a sandboxed Terraform command gets (the shell's allow-list, narrowed).
 *
 * `init` and `plan` run what the agent wrote with the job's cloud credentials in the
 * environment. GitHub is on the shell's allow-list for module sources and provider
 * downloads, but it is also the one place an attacker's own token can write to: `data
 * "external"` that POSTs the environment to `api.github.com` with a PAT carried in injected
 * issue text needs nothing the shell holds. So `init` (and `get`, `providers lock`), which
 * download code, get the GitHub hosts the tree's own declared module sources and providers need
 * and no others, and never `api.github.com`; `plan` and every other command that runs the tree
 * get no GitHub host at all, since `init` already fetched what they use:
 *
 *  - a `git::https://github.com/...` or `github.com/org/repo` module source, or a module from
 *    the public registries (which resolves to a GitHub clone): `github.com`, git over https;
 *  - a provider from a namespace other than `hashicorp` (its releases are GitHub release
 *    assets) or any provider under OpenTofu (its registry points at GitHub releases):
 *    `github.com` and the two release-asset hosts;
 *  - a module fetched as an `https://github.com/...` archive: `github.com` and
 *    `codeload.github.com`.
 *
 * It reads the root's own configuration and the local modules it calls. What it cannot see
 * (a module's own `git::` sources, known only once it is downloaded) is not guessed: the host
 * stays refused, and the log says which, so the repo can add it under `shell_network_allow`.
 * Anything it cannot place (a source that is an expression, an unreadable file, an ssh or
 * plain-http URL) adds nothing: when unsure, closed.
 */

const GITHUB = "github.com";
const RELEASE_HOSTS = [
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
] as const;
const CODELOAD = "codeload.github.com";
/** the public registries: their modules resolve to a GitHub clone, their provider listings to GitHub releases. */
const PUBLIC_REGISTRIES: ReadonlySet<string> = new Set([
  "registry.terraform.io",
  "registry.opentofu.org",
]);

interface GithubNeeds {
  /** `github.com` itself: a git clone over https, or the first hop of a download */
  github: boolean;
  /** release assets, which GitHub redirects to its asset hosts */
  releases: boolean;
  /** a repository archive, which GitHub redirects to codeload */
  archive: boolean;
}

/** what one module `source` needs from GitHub. */
function moduleSourceNeeds(source: string, kind: string, needs: GithubNeeds): void {
  if (kind === "git" || kind === "remote") {
    const base = splitModuleSource(source).base.trim();
    if (/^github\.com\//i.test(base)) {
      needs.github = true;
    } else if (/^git::https:\/\//i.test(base)) {
      if (urlHost(base.slice("git::".length)) === GITHUB) needs.github = true;
    } else if (/^https:\/\//i.test(base) && urlHost(base) === GITHUB) {
      // a plain `https://github.com/org/repo/archive/...zip`; `api.github.com` is never added
      needs.github = true;
      needs.archive = true;
    }
    // ssh, `git@`, plain http and other forges name no GitHub host
    return;
  }
  if (kind === "registry") {
    const segments = splitModuleSource(source).base.split("/");
    // `namespace/name/provider` is the public registry's; a host-prefixed one is another registry's
    if (segments.length === 3 || PUBLIC_REGISTRIES.has(segments[0]?.toLowerCase() ?? "")) {
      needs.github = true;
    }
  }
  // local, dynamic (an expression) and unknown shapes add nothing
}

function urlHost(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** does a `required_providers` source come from GitHub releases? Anything but `hashicorp/*` on a public registry does. */
function providerSourceNeedsGithub(source: string): boolean {
  const parts = source.trim().toLowerCase().split("/");
  if (parts.length === 3) {
    // `host/namespace/type`: only the public registries are GitHub-backed; a private one is the repo's to allow
    if (!PUBLIC_REGISTRIES.has(parts[0] ?? "")) return false;
    return parts[1] !== "hashicorp";
  }
  return parts.length === 2 && parts[0] !== "hashicorp";
}

function providerSourcesIn(hcl: string): string[] {
  const out: string[] = [];
  const header = /required_providers\s*\{/g;
  while (header.exec(hcl) !== null) {
    const body = matchBraceBody(hcl, header.lastIndex - 1);
    if (!body) break;
    header.lastIndex = body.end + 1;
    for (const m of body.text.matchAll(/\bsource\s*=\s*"([^"]+)"/g)) out.push(m[1] ?? "");
  }
  return out;
}

/** modules and providers of a `*.tf.json` file; anything that is not the documented shape adds nothing. */
function jsonDeclarations(text: string): { modules: string[]; providers: string[] } {
  const modules: string[] = [];
  const providers: string[] = [];
  try {
    const doc = JSON.parse(text) as {
      module?: unknown;
      terraform?: unknown;
    };
    const blocks = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);
    for (const group of blocks(doc.module)) {
      if (group === null || typeof group !== "object") continue;
      for (const call of Object.values(group as Record<string, unknown>)) {
        for (const body of blocks(call)) {
          const source = (body as { source?: unknown } | null)?.source;
          if (typeof source === "string") modules.push(source);
        }
      }
    }
    for (const terraform of blocks(doc.terraform)) {
      for (const required of blocks(
        (terraform as { required_providers?: unknown } | null)?.required_providers,
      )) {
        if (required === null || typeof required !== "object") continue;
        for (const entry of Object.values(required as Record<string, unknown>)) {
          const source = (entry as { source?: unknown } | null)?.source;
          if (typeof source === "string") providers.push(source);
        }
      }
    }
  } catch {
    // not parseable: it adds nothing
  }
  return { modules, providers };
}

/** the GitHub needs of the configuration in `rootDir` and the local modules it calls. */
function githubNeedsOf(rootDir: string, cli: string): GithubNeeds {
  const needs: GithubNeeds = { github: false, releases: false, archive: false };
  // OpenTofu's registry lists every provider as a GitHub release
  if (posix.basename(cli.replaceAll("\\", "/")).startsWith("tofu")) {
    needs.github = true;
    needs.releases = true;
  }
  const snap = new TreeSnapshot();
  let dirs: string[];
  try {
    dirs = localModuleClosure(rootDir, snap).dirs;
  } catch {
    return needs;
  }
  for (const dir of dirs) {
    for (const file of configFilesIn(dir, snap)) {
      const text = snap.text(file);
      if (text === null) continue;
      if (file.endsWith(".json")) {
        const found = jsonDeclarations(text);
        for (const source of found.modules) {
          moduleSourceNeeds(source, splitModuleSource(source).kind, needs);
        }
        if (found.providers.some(providerSourceNeedsGithub)) needs.releases = true;
        continue;
      }
      for (const block of parseModuleBlocks(text))
        moduleSourceNeeds(block.source, block.kind, needs);
      if (providerSourcesIn(text).some(providerSourceNeedsGithub)) needs.releases = true;
    }
  }
  if (needs.releases) needs.github = true;
  return needs;
}

/** the GitHub hosts a Terraform run in `rootDir` is to reach, derived from its configuration. */
export function terraformGithubHosts(rootDir: string, cli: string): string[] {
  const needs = githubNeedsOf(rootDir, cli);
  const hosts: string[] = [];
  if (needs.github) hosts.push(GITHUB);
  if (needs.releases) hosts.push(...RELEASE_HOSTS);
  if (needs.archive) hosts.push(CODELOAD);
  return hosts;
}

/** a host on GitHub's own domains, whether or not it is one of the defaults. */
function isGithubHost(host: string): boolean {
  const h = host.toLowerCase();
  return (
    GITHUB_SHELL_NETWORK_HOSTS.includes(h) ||
    h === GITHUB ||
    h.endsWith(".github.com") ||
    h === "githubusercontent.com" ||
    h.endsWith(".githubusercontent.com")
  );
}

/**
 * A host a run of the tree's code must not reach whatever the repo listed: the GitHub domains
 * and the other places a token takes publishes (container images, pages, package indexes).
 * `init` downloads from a repo-listed one; `plan` runs the code with the cloud credentials.
 */
function isPublishHost(host: string): boolean {
  const h = host.toLowerCase();
  return (
    isGithubHost(h) ||
    h === "ghcr.io" ||
    h === "github.io" ||
    h.endsWith(".github.io") ||
    h === "registry.npmjs.org" ||
    h === "registry.yarnpkg.com" ||
    h === "upload.pypi.org"
  );
}

/** the Terraform subcommands that download code (providers, modules); every other one runs it. */
export function terraformFetchesCode(args: readonly string[]): boolean {
  const [sub, second] = args.filter((a) => !a.startsWith("-"));
  if (sub === "providers") return second === "lock" || second === "mirror";
  return sub === "init" || sub === "get";
}

/**
 * The allow-list for a sandboxed Terraform command in `rootDir`.
 *
 * A command that downloads code (`init`, `get`, `providers lock`) gets the shell's list less
 * the GitHub defaults, plus the GitHub hosts its configuration needs; a GitHub host the repo
 * itself put in `shell_network_allow` stays. Any other command (`plan` above all) runs the
 * tree's code while it holds the cloud credentials, and everything it needs was fetched by
 * `init`, so it gets no GitHub host at all, not even one the repo listed, and no other host that
 * takes publishes (`ghcr.io`, `*.github.io`, the npm and PyPI upload hosts): a `data "external"`
 * or a provider could otherwise write there with a token of the attacker's.
 */
export function terraformEgressHosts(
  policy: Pick<ShellNetworkPolicy, "hosts" | "extra">,
  rootDir: string,
  cli: string,
  args: readonly string[] = ["init"],
): string[] {
  const withheld = new Set(GITHUB_SHELL_NETWORK_HOSTS);
  if (!terraformFetchesCode(args)) return policy.hosts.filter((h) => !isPublishHost(h));
  const hosts = policy.hosts.filter((h) => !withheld.has(h) || (policy.extra ?? []).includes(h));
  for (const host of terraformGithubHosts(rootDir, cli))
    if (!hosts.includes(host)) hosts.push(host);
  return hosts;
}
