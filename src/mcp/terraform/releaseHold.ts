/**
 * The release hold: which registry releases a run may propose.
 *
 * On 5 December 2026 two HashiCorp bot accounts pushed secret-stealing workflows to twelve
 * HashiCorp repositories (terraform-provider-aws, -azurerm, -google, very likely -hcp, vault,
 * packer and others). The leaked credentials apparently include the release signing key and the
 * Terraform Registry sync token. No tampered release has been found; the risk is the NEXT
 * release, which could be correctly signed and hostile. Sources:
 * https://www.aikido.dev/blog/stolen-hashicorp-release-keys-users-at-risk and
 * https://www.stepsecurity.io/blog/hashicorp-ci-bot-compromise-timeline
 *
 * Two independent rules decide what version lookups may offer:
 *
 *  - the HOLD: no HashiCorp release published on or after {@link HASHICORP_BREACH_HOLD_FROM},
 *    on by default, lifted by the single `hashicorp_release_hold: false` input once HashiCorp
 *    confirms the keys are rotated;
 *  - a MINIMUM RELEASE AGE: nothing newer than N days (default 7), whoever publishes it, so a
 *    hostile release has time to be noticed before it is proposed. `0` turns it off.
 *
 * Pure: no network, no clock of its own (`now` is passed in).
 *
 * UNKNOWN PUBLISH DATES. The registry's version list carries no dates; they come from a second
 * lookup that can fail. A HashiCorp release whose date is unknown is therefore held unless it is
 * at or below the last release published before the breach (the table below) — failing open on
 * the one thing this exists to stop would make the hold hold only while the registry answers.
 * Elsewhere an unknown date cannot be judged and the release is allowed.
 */

import { isGreaterThan, normalize } from "verkit";

/** First instant of the hold: HashiCorp releases published at or after this are never offered. */
export const HASHICORP_BREACH_HOLD_FROM = "2026-12-05T00:00:00Z";

export const DEFAULT_MIN_RELEASE_AGE_DAYS = 7;

export interface ReleasePolicy {
  /** hold every HashiCorp release published on or after {@link HASHICORP_BREACH_HOLD_FROM}. */
  hashicorpHold: boolean;
  /** the youngest release a run may offer, in days; 0 disables the rule. */
  minAgeDays: number;
}

export const DEFAULT_RELEASE_POLICY: ReleasePolicy = {
  hashicorpHold: true,
  minAgeDays: DEFAULT_MIN_RELEASE_AGE_DAYS,
};

/**
 * The newest release of each provider published BEFORE the breach (StepSecurity, 8 Dec 2026).
 * Only consulted when a release's publish date is unknown. Keyed by `namespace/name`.
 */
const LAST_RELEASE_BEFORE_BREACH: Readonly<Record<string, string>> = {
  "hashicorp/aws": "6.75.0",
  "hashicorp/azurerm": "5.16.0",
  "hashicorp/google": "8.12.0",
  "hashicorp/google-beta": "8.12.0",
  "hashicorp/hcp": "0.115.0",
};

export type SkipReason = "hashicorp-breach-hold" | "too-new" | "publish-date-unknown";

export interface DatedRelease {
  version: string;
  /** ISO-8601 publish time, or null when the registry did not say. */
  publishedAt: string | null;
}

export interface SkippedRelease {
  version: string;
  reason: SkipReason;
  publishedAt: string | null;
  /** one sentence a PR body or report can quote. */
  message: string;
}

const PUBLIC_REGISTRY_HOSTS: ReadonlySet<string> = new Set([
  "registry.terraform.io",
  "registry.opentofu.org",
]);

/** `hashicorp/aws`, `registry.terraform.io/hashicorp/consul/aws`: published by the `hashicorp` namespace. */
export function isHashicorpSource(source: string): boolean {
  const segments = source.toLowerCase().split("/").filter(Boolean);
  const first = segments[0];
  if (first !== undefined && PUBLIC_REGISTRY_HOSTS.has(first)) segments.shift();
  return segments.length >= 2 && segments[0] === "hashicorp";
}

function bareSource(source: string): string {
  const segments = source.toLowerCase().split("/").filter(Boolean);
  const first = segments[0];
  if (first !== undefined && PUBLIC_REGISTRY_HOSTS.has(first)) segments.shift();
  return segments.slice(0, 2).join("/");
}

function parseTime(text: string | null): number | null {
  if (text === null) return null;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : ms;
}

const DAY_MS = 86_400_000;
const HOLD_FROM_MS = Date.parse(HASHICORP_BREACH_HOLD_FROM);

function atOrBelowLastGood(source: string, version: string): boolean {
  const ceiling = LAST_RELEASE_BEFORE_BREACH[bareSource(source)];
  const exact = normalize(version);
  if (ceiling === undefined || exact === null) return false;
  return !isGreaterThan(exact, ceiling);
}

function skip(release: DatedRelease, reason: SkipReason, message: string): SkippedRelease {
  return { version: release.version, reason, publishedAt: release.publishedAt, message };
}

export function applyReleasePolicy(params: {
  source: string;
  releases: readonly DatedRelease[];
  policy: ReleasePolicy;
  now: Date;
}): { allowed: string[]; skipped: SkippedRelease[] } {
  const { source, releases, policy, now } = params;
  const hashicorp = isHashicorpSource(source);
  const allowed: string[] = [];
  const skipped: SkippedRelease[] = [];
  for (const release of releases) {
    const published = parseTime(release.publishedAt);
    if (hashicorp && policy.hashicorpHold) {
      if (published !== null && published >= HOLD_FROM_MS) {
        skipped.push(
          skip(
            release,
            "hashicorp-breach-hold",
            `${source} ${release.version} was published on or after 5 December 2026, when HashiCorp's release signing key was stolen; it is held until the hashicorp_release_hold input is set to false.`,
          ),
        );
        continue;
      }
      if (published === null && !atOrBelowLastGood(source, release.version)) {
        skipped.push(
          skip(
            release,
            "publish-date-unknown",
            `${source} ${release.version} has no publish date from the registry, so it cannot be shown to predate the 5 December 2026 HashiCorp breach; it is held until the hashicorp_release_hold input is set to false.`,
          ),
        );
        continue;
      }
    }
    if (
      policy.minAgeDays > 0 &&
      published !== null &&
      now.getTime() - published < policy.minAgeDays * DAY_MS
    ) {
      skipped.push(
        skip(
          release,
          "too-new",
          `${source} ${release.version} was published less than ${policy.minAgeDays} days ago; it is not offered until it has been out that long (minimum_release_age_days).`,
        ),
      );
      continue;
    }
    allowed.push(release.version);
  }
  return { allowed, skipped };
}
