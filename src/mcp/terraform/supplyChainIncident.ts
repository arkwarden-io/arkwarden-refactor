/**
 * The HashiCorp CI breach of 5 December 2026, as data the supply-chain rules share.
 *
 * Two HashiCorp bot accounts pushed secret-stealing workflows to twelve HashiCorp repositories
 * (terraform-provider-aws, -azurerm, -google, very likely -hcp, vault, packer and others). The
 * leaked credentials apparently include the release signing key and the Terraform Registry sync
 * token. No tampered release has been found; the exposure is the NEXT release, which could be
 * correctly signed and hostile. These rules do not claim any release IS hostile. They flag the
 * ways a repository would install one without a human looking: ranges with no lock file, a CI
 * step that re-resolves providers on every run, an update bot that merges unreviewed, and a lock
 * file that already records a release from after the breach.
 */

/** First instant of the incident: a HashiCorp release published on or after this is not trusted. */
export const HASHICORP_BREACH_START = "2026-12-05T00:00:00Z";

/** the instant above, in milliseconds, for date comparison. */
export const HASHICORP_BREACH_START_MS = Date.parse(HASHICORP_BREACH_START);

/**
 * The newest release of each HashiCorp provider published BEFORE the breach (StepSecurity,
 * 8 December 2026). Keyed by `namespace/name`. A lock-file entry for one of these providers at a
 * HIGHER version was necessarily published after it, hence after 3 December at the earliest and,
 * since these are the last releases before the compromise, on or after the breach: the one case
 * where a publish date is known from data this package ships.
 */
export const LAST_RELEASE_BEFORE_BREACH: Readonly<Record<string, string>> = {
  "hashicorp/aws": "6.75.0",
  "hashicorp/azurerm": "5.16.0",
  "hashicorp/google": "8.12.0",
  "hashicorp/google-beta": "8.12.0",
  "hashicorp/hcp": "0.115.0",
};

/** Where the claims in the findings come from; quoted in every finding's help text. */
const INCIDENT_SOURCES = [
  // HashiCorp's own bulletin first: the primary source, published 7 December 2026
  "https://discuss.hashicorp.com/t/hcsec-2026-64-security-update-regarding-hashicorp-ci-systems/78844",
  "https://www.aikido.dev/blog/stolen-hashicorp-release-keys-users-at-risk",
  "https://www.stepsecurity.io/blog/hashicorp-ci-bot-compromise-timeline",
  "https://thehackernews.com/2026/12/hashicorp-urges-users-to-pause.html",
] as const;

/** The paragraph every supply-chain finding ends its help text with. */
export const INCIDENT_NOTE =
  "Why it matters now: on 5 December 2026 two HashiCorp bot accounts pushed secret-stealing " +
  "workflows to twelve HashiCorp repositories, apparently taking the release signing key and the " +
  "Terraform Registry sync token, so a later HashiCorp release could be correctly signed and still " +
  "hostile. No tampered release has been found, and HashiCorp has urged users to pause updates. " +
  `Sources: HashiCorp's own bulletin HCSEC-2026-64 (${INCIDENT_SOURCES[0]}), then Aikido ` +
  `(${INCIDENT_SOURCES[1]}), StepSecurity (${INCIDENT_SOURCES[2]}) and The Hacker News on ` +
  `HashiCorp's guidance (${INCIDENT_SOURCES[3]}).`;

const PUBLIC_HOSTS: ReadonlySet<string> = new Set([
  "registry.terraform.io",
  "registry.opentofu.org",
]);

/** `registry.terraform.io/hashicorp/aws` and `hashicorp/aws` both become `hashicorp/aws`. */
export function bareProviderSource(source: string): string {
  const segments = source.toLowerCase().split("/").filter(Boolean);
  const first = segments[0];
  if (first !== undefined && PUBLIC_HOSTS.has(first)) segments.shift();
  return segments.join("/");
}

export function isHashicorpProvider(source: string): boolean {
  const bare = bareProviderSource(source).split("/");
  return bare.length === 2 && bare[0] === "hashicorp";
}
