/**
 * The `.terraform.lock.hcl` rules: a root with none, one whose checksums cover a single platform,
 * and one that pins a HashiCorp release from after the 5 December 2026 breach.
 *
 * WHY THE LOCK FILE IS THE CONTROL. A provider constraint says which versions are acceptable; the
 * lock file says which one was reviewed, and its hashes are what `init` checks the download
 * against. Without it every `init` trusts whatever the registry serves that day, and the day a
 * correctly signed but hostile release exists (see [[supplyChainIncident]]) that is every run.
 *
 * SCOPED TO ROOTS. A child module has no lock file of its own: the root's decides. Reporting every
 * module in a monorepo would be twenty findings for one missing file.
 *
 * BANDS. Missing and single-platform are advisory: Terragrunt and generate-in-CI pipelines are
 * legitimate and cannot be told from neglect by reading the repository. The post-breach release
 * rule is the one verified claim, and only for providers whose last pre-breach release this
 * package ships — a version above it was published after it. Every other HashiCorp provider is
 * undatable from here; for those the advisory rule uses git's last commit date for the lock file,
 * and says only that an entry MAY have been refreshed.
 *
 * Pure over what it is handed: the tree, the lock-file texts, and a function that answers
 * "when did git last change this file". The git call lives in the scanner adapter.
 */

import { isGreaterThan, normalize } from "verkit";
import { classifyRootDirs, groupFilesByDir } from "#app/mcp/roots";
import { lineOf, parseBlocks } from "#app/mcp/terraform/hcl";
import {
  BAND_SEVERITY,
  LOCK_FILE_CHANGED_AFTER_BREACH,
  LOCK_FILE_POST_BREACH_RELEASE,
  MISSING_PROVIDER_LOCK_FILE,
  NATIVE_SOURCE,
  SINGLE_PLATFORM_LOCK_FILE,
} from "#app/mcp/terraform/nativeRules";
import { where } from "#app/mcp/terraform/prose";
import { parseRequiredProviders } from "#app/mcp/terraform/scanners";
import {
  bareProviderSource,
  HASHICORP_BREACH_START,
  HASHICORP_BREACH_START_MS,
  INCIDENT_NOTE,
  isHashicorpProvider,
  LAST_RELEASE_BEFORE_BREACH,
} from "#app/mcp/terraform/supplyChainIncident";
import { compareText } from "#app/mcp/terraform/text";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { buildConcern, type Concern, type CoverageGap } from "#app/mcp/terraform/types";

export const LOCK_FILE_NAME = ".terraform.lock.hcl";

/** repo-relative directory of a posix path; "" for the top level (the form `groupFilesByDir` uses). */
function dirOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

export interface LockedProvider {
  /** `namespace/name`, without the registry host. */
  source: string;
  version: string | null;
  constraints: string | null;
  /** distinct `h1:` hashes: one per platform the entry was verified on. */
  h1: number;
  /** distinct `zh:` hashes: one per platform package the registry listed. */
  zh: number;
  /** 1-based line of the entry's header. */
  line: number;
}

/** Every provider entry of a lock file. Unparseable text yields no entries, never a throw. */
export function parseLockFile(hcl: string): LockedProvider[] {
  return parseBlocks(hcl, ["provider"]).flatMap((block): LockedProvider[] => {
    const address = block.labels[0];
    if (!address) return [];
    const h1 = new Set<string>();
    const zh = new Set<string>();
    for (const m of block.body.matchAll(/"(h1|zh):([^"\s]+)"/g)) {
      (m[1] === "h1" ? h1 : zh).add(m[2] ?? "");
    }
    return [
      {
        source: bareProviderSource(address),
        version: /(?:^|\n)\s*version\s*=\s*"([^"\n]+)"/.exec(block.body)?.[1] ?? null,
        constraints: /(?:^|\n)\s*constraints\s*=\s*"([^"\n]+)"/.exec(block.body)?.[1] ?? null,
        h1: h1.size,
        zh: zh.size,
        line: block.line,
      },
    ];
  });
}

/** a root's own words for why it is one; mirrors the version-requirement rules. */
const USES_PROVIDER = /(?:^|\n)\s*(?:provider\s+"|(?:resource|data)\s+"(?!terraform_)[A-Za-z])/;

function rootUsesProviders(files: readonly SourceFile[]): boolean {
  return files.some((f) => USES_PROVIDER.test(f.hcl) || parseRequiredProviders(f.hcl).length > 0);
}

/** where to anchor a finding about a missing file: the root's `required_providers`, else a provider. */
function anchorFor(files: readonly SourceFile[]): { file: string; line: number } {
  for (const re of [/required_providers\s*\{/, /(?:^|\n)\s*provider\s+"/]) {
    for (const f of files) {
      const m = re.exec(f.hcl);
      if (m)
        return { file: f.path, line: lineOf(f.hcl, m.index + (m[0].startsWith("\n") ? 1 : 0)) };
    }
  }
  const first = [...files].sort((a, b) => compareText(a.path, b.path))[0];
  return { file: first?.path ?? "", line: 1 };
}

function afterCeiling(source: string, version: string | null): string | null {
  const ceiling = LAST_RELEASE_BEFORE_BREACH[source];
  const exact = version === null ? null : normalize(version);
  if (ceiling === undefined || exact === null) return null;
  return isGreaterThan(exact, ceiling) ? ceiling : null;
}

function parseTime(text: string | null): number | null {
  if (text === null) return null;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : ms;
}

export interface LockScanInput {
  files: readonly SourceFile[];
  /** repo-relative lock-file path (`infra/.terraform.lock.hcl`) to its text. */
  lockFiles: ReadonlyMap<string, string>;
  /** true when the walk that found the lock files was cut short, so absence proves nothing. */
  lockWalkTruncated: boolean;
  /** ISO date of git's last commit to the file, or null when git cannot say. */
  commitDateOf: (path: string) => string | null;
}

export function scanProviderLockFiles(input: LockScanInput): {
  concerns: Concern[];
  gaps?: CoverageGap[];
} {
  const { files, lockFiles, lockWalkTruncated, commitDateOf } = input;
  const concerns: Concern[] = [];
  const gaps: CoverageGap[] = [];

  // --- a root with no lock file ------------------------------------------------
  const byDir = groupFilesByDir(files);
  const { roots } = classifyRootDirs(byDir);
  const lockDirs = new Set([...lockFiles.keys()].map((p) => dirOf(p)));
  if (lockWalkTruncated) {
    gaps.push({
      check: `${NATIVE_SOURCE}:${MISSING_PROVIDER_LOCK_FILE}`,
      reason:
        "the walk for `.terraform.lock.hcl` files stopped at its file or depth limit — whether each " +
        "root has a lock file was not established",
    });
  } else {
    for (const [dir, dirFiles] of byDir) {
      if (!roots.has(dir) || lockDirs.has(dir) || !rootUsesProviders(dirFiles)) continue;
      const anchor = anchorFor(dirFiles);
      if (!anchor.file) continue;
      concerns.push(
        buildConcern({
          source: NATIVE_SOURCE,
          rule: MISSING_PROVIDER_LOCK_FILE,
          file: anchor.file,
          line: anchor.line,
          severity: BAND_SEVERITY.advisory,
          category: "security",
          evidence:
            `${where(dir)} is a Terraform root that uses providers, and there is no ` +
            `\`${LOCK_FILE_NAME}\` beside it: nothing in the repository records which provider ` +
            "release was reviewed or its checksums, so every `init` trusts whatever the registry serves that day",
          remediation_hint:
            "Run `terraform init` (or `tofu init`) in this directory and commit the `" +
            `${LOCK_FILE_NAME}\` it writes, then add the other platforms your CI and developers use ` +
            "with `terraform providers lock -platform=linux_amd64 -platform=darwin_arm64 " +
            "-platform=windows_amd64`. Take provider updates deliberately, in a pull request that " +
            `changes the lock file. If a pipeline generates the file on purpose, suppress this finding with the reason. ${INCIDENT_NOTE}`,
        }),
      );
    }
  }

  // --- the lock files themselves -------------------------------------------------
  for (const [path, text] of [...lockFiles].sort(([a], [b]) => compareText(a, b))) {
    const entries = parseLockFile(text);

    const thin = entries.filter((e) => e.h1 <= 1 && e.zh <= 1);
    if (thin.length > 0) {
      const names = thin.map((e) => `${e.source}${e.version ? ` ${e.version}` : ""}`).join(", ");
      concerns.push(
        buildConcern({
          source: NATIVE_SOURCE,
          rule: SINGLE_PLATFORM_LOCK_FILE,
          file: path,
          line: thin[0]?.line ?? 1,
          severity: BAND_SEVERITY.advisory,
          category: "security",
          evidence:
            `${thin.length} of ${entries.length} provider entries in \`${path}\` carry checksums for ` +
            `at most one platform (${names}), so a runner on another platform installs a package the ` +
            "lock file has no checksum for",
          remediation_hint:
            "Record every platform you run on: `terraform providers lock -platform=linux_amd64 " +
            "-platform=darwin_arm64 -platform=windows_amd64`, commit the result, and run `init` with " +
            "`-lockfile=readonly` in CI so a missing checksum fails the job instead of being added. " +
            `If every consumer runs one platform, suppress this finding with the reason. ${INCIDENT_NOTE}`,
        }),
      );
    }

    // verified: the shipped table says this version came after the last pre-breach release
    for (const e of entries) {
      const ceiling = isHashicorpProvider(e.source) ? afterCeiling(e.source, e.version) : null;
      if (ceiling === null) continue;
      concerns.push(
        buildConcern({
          source: NATIVE_SOURCE,
          rule: LOCK_FILE_POST_BREACH_RELEASE,
          file: path,
          line: e.line,
          severity: "high",
          category: "security",
          evidence:
            `\`${path}\` pins ${e.source} ${e.version}, a release newer than ${ceiling}, the last one ` +
            `HashiCorp published before ${HASHICORP_BREACH_START.slice(0, 10)}. It was therefore published ` +
            "after HashiCorp's release signing key was stolen, so its signature does not prove it came " +
            "from HashiCorp's own pipeline",
          remediation_hint:
            `Pin ${e.source} back to ${ceiling} or earlier — set the constraint to that exact version ` +
            "and run `terraform init -upgrade` once, locally, to rewrite the lock file — and keep updates " +
            "held until HashiCorp confirms its keys are rotated. If this release has already run in CI " +
            `or reached \`apply\`, treat the credentials that job held as exposed. ${INCIDENT_NOTE}`,
        }),
      );
    }

    // advisory: entries this package cannot date, in a file git says changed after the breach
    const undatable = entries.filter(
      (e) => isHashicorpProvider(e.source) && LAST_RELEASE_BEFORE_BREACH[e.source] === undefined,
    );
    if (undatable.length > 0) {
      const changed = parseTime(commitDateOf(path));
      if (changed !== null && changed >= HASHICORP_BREACH_START_MS) {
        const names = undatable.map((e) => `${e.source} ${e.version ?? "(no version)"}`).join(", ");
        concerns.push(
          buildConcern({
            source: NATIVE_SOURCE,
            rule: LOCK_FILE_CHANGED_AFTER_BREACH,
            file: path,
            line: undatable[0]?.line ?? 1,
            severity: BAND_SEVERITY.advisory,
            category: "security",
            evidence:
              `\`${path}\` was last committed on or after ${HASHICORP_BREACH_START.slice(0, 10)} and ` +
              `pins HashiCorp providers whose release dates are not known here (${names}), so one may ` +
              "have been refreshed to a release published after the breach",
            remediation_hint:
              "Check each listed version's publish date on the Terraform Registry. Any published on or " +
              "after 5 December 2026 should be pinned back to the release before it until HashiCorp " +
              `confirms its keys are rotated. ${INCIDENT_NOTE}`,
          }),
        );
      }
    }
  }

  return { concerns, ...(gaps.length > 0 ? { gaps } : {}) };
}
