/**
 * `terraform_provider_upgrade` — the tool, not the matcher.
 *
 * `transformPacks.test.ts` covers pack selection and `matchTransforms`. The tool
 * that binds them had no test, and it owns three behaviours the matcher cannot:
 *
 *  1. It CLEARS stale session state when no pack applies. The docstring spells
 *     out why — the natural way to reach that branch is the agent bumping the pin
 *     and re-running to check its work, and a leftover `upgradeIntent` would let a
 *     later `terraform_plan` sign a `plan-proven` verdict over the PRE-edit
 *     transform list, including entries the agent deliberately deferred.
 *  2. It sorts needs-human FIRST and only then truncates, so state-moving
 *     transforms survive a cut that a zone full of renamed DNS records would
 *     otherwise fill.
 *  3. It reports matched SITES and deduped transform ids under different names,
 *     because for a large repo they differ by an order of magnitude.
 *
 * Real temp workspaces, real packs, no mocking of the module under test.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { buildLocalContext } from "#app/mcp/buildLocalContext";
import type { LocalToolContext } from "#app/mcp/localContext";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { runProviderUpgrade } from "#app/mcp/terraform/tools/providerUpgrade";

/** `required_providers` pinning one provider to a lower-bound major. */
const versions = (provider: string, source: string, constraint: string) => `
terraform {
  required_providers {
    ${provider} = {
      source  = "${source}"
      version = "${constraint}"
    }
  }
}
`;

const CLOUDFLARE_V4 = versions("cloudflare", "cloudflare/cloudflare", "~> 4.0");
const AWS_V5 = versions("aws", "hashicorp/aws", "~> 5.0");

function workspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-upgrade-"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

function ctxFor(cwd: string): LocalToolContext {
  return buildLocalContext({ cwd });
}

type Result = {
  applicable: boolean;
  pinned_providers?: { provider: string; major: number | null }[];
  matched_sites?: number;
  transforms_detected?: number;
  transforms_needing_human?: number;
  transforms?: { id: string; needs_human: boolean; schema_agreement: string }[];
  truncated?: string;
  note: string;
  packs?: { provider: string; from_major: number; to_major: number; matched: number }[];
};

const run = (ctx: LocalToolContext) => runProviderUpgrade(ctx) as unknown as Result;

describe("terraform_provider_upgrade — pack selection", () => {
  it("selects the pack whose from_major matches the pinned lower bound", () => {
    const cwd = workspace({
      "versions.tf": CLOUDFLARE_V4,
      "main.tf": 'resource "cloudflare_record" "a" {\n  zone_id = "z"\n}\n',
    });

    const result = run(ctxFor(cwd));

    expect(result.applicable).toBe(true);
    expect(result.packs?.[0]?.provider).toBe("cloudflare");
    expect(result.packs?.[0]?.from_major).toBe(4);
    expect(result.packs?.[0]?.to_major).toBe(5);
  });

  it("matches NOTHING for an unpinned provider — guessing the major is the failure mode", () => {
    // Handing someone a v4→v5 migration because their unconstrained pin happens
    // to resolve to v4 today is how you get an unasked-for breaking change.
    const cwd = workspace({
      "versions.tf": versions("cloudflare", "cloudflare/cloudflare", ">= 0"),
      "main.tf": 'resource "cloudflare_record" "a" {\n  zone_id = "z"\n}\n',
    });

    const result = run(ctxFor(cwd));

    expect(result.applicable).toBe(false);
    expect(result.note).toContain("unpinned provider matches nothing");
  });

  it("reports the pins it read, so a wrong selection is diagnosable", () => {
    const cwd = workspace({ "versions.tf": CLOUDFLARE_V4, "main.tf": "" });
    const result = run(ctxFor(cwd));
    expect(result.pinned_providers).toContainEqual(
      expect.objectContaining({ provider: "cloudflare", major: 4 }),
    );
  });

  it("lists the packs that DO exist when none applies, rather than a bare no", () => {
    const cwd = workspace({ "main.tf": 'resource "aws_s3_bucket" "b" {}\n' });
    const result = run(ctxFor(cwd));

    expect(result.applicable).toBe(false);
    expect(result.note).toContain("cloudflare v4→v5");
  });
});

describe("terraform_provider_upgrade — stale session state is cleared", () => {
  it("drops a previous run's upgrade intent when no pack applies any more", () => {
    // The regression this exists to prevent: the agent bumps the pin, re-runs to
    // check its work, and a later plan signs `plan-proven` over the pre-edit
    // transform list — including transforms it deliberately deferred.
    const cwd = workspace({
      "versions.tf": CLOUDFLARE_V4,
      "main.tf": 'resource "cloudflare_record" "a" {\n  zone_id = "z"\n}\n',
    });
    const ctx = ctxFor(cwd);

    run(ctx);
    const session = scanSessionOf(ctx.toolState);
    expect(session.upgradeIntent, "precondition: an intent was recorded").toBeDefined();
    expect(session.transformMatches?.length).toBeGreaterThan(0);
    session.planFollowedUpgradeDetection = true;

    // the agent bumps the pin — the pack no longer applies
    writeFileSync(
      join(cwd, "versions.tf"),
      versions("cloudflare", "cloudflare/cloudflare", "~> 5.0"),
    );
    run(ctx);

    expect(session.upgradeIntent).toBeUndefined();
    expect(session.transformMatches).toBeUndefined();
    expect(session.planFollowedUpgradeDetection).toBeUndefined();
  });

  it("records the intent for the FIRST applicable pack, with deduped transform ids", () => {
    const cwd = workspace({
      "versions.tf": CLOUDFLARE_V4,
      "main.tf":
        'resource "cloudflare_record" "a" {\n  zone_id = "z"\n}\n' +
        'resource "cloudflare_record" "b" {\n  zone_id = "z"\n}\n',
    });
    const ctx = ctxFor(cwd);

    run(ctx);
    const intent = scanSessionOf(ctx.toolState).upgradeIntent;

    expect(intent?.provider).toBe("cloudflare");
    expect(intent?.from_major).toBe(4);
    expect(intent?.to_major).toBe(5);
    // two resources, one transform entry — ids are deduped and sorted
    expect(intent?.transform_ids).toEqual([...new Set(intent?.transform_ids)].sort());
  });
});

describe("terraform_provider_upgrade — sites vs transforms are counted separately", () => {
  it("counts every matched SITE but dedupes transform ids", () => {
    // One entry firing on three resources is three sites and one transform. The
    // signed bundle counts the deduped ids, so the two must be named differently
    // rather than disagreeing under one name.
    const cwd = workspace({
      "versions.tf": CLOUDFLARE_V4,
      "main.tf": ["a", "b", "c"]
        .map((n) => `resource "cloudflare_record" "${n}" {\n  zone_id = "z"\n}\n`)
        .join(""),
    });

    const result = run(ctxFor(cwd));

    // 3 resource sites + the pack's one unconditional advisory entry
    // (`use-tf-migrate`, a provider_setting that fires once per applicable pack).
    expect(result.matched_sites).toBe(4);
    expect(result.transforms_detected).toBe(2);

    const rename = (result.transforms ?? []).filter(
      (t) => t.id === "cloudflare.4-5.resource.cloudflare_record",
    );
    expect(rename.length, "one entry fired on three resources = three sites").toBe(3);
  });

  it("carries the vendor-tool advisory once, not once per matched resource", () => {
    const cwd = workspace({
      "versions.tf": CLOUDFLARE_V4,
      "main.tf": ["a", "b", "c"]
        .map((n) => `resource "cloudflare_record" "${n}" {\n  zone_id = "z"\n}\n`)
        .join(""),
    });

    const advisories = (run(ctxFor(cwd)).transforms ?? []).filter(
      (t) => t.id === "cloudflare.4-5.use-tf-migrate",
    );
    expect(advisories.length).toBe(1);
  });
});

describe("terraform_provider_upgrade — the dangerous transforms survive truncation", () => {
  it("puts needs-human entries first, so a 60-site cut cannot drop them", () => {
    // A zone with hundreds of renamed records would otherwise fill every slot and
    // push the state-moving transforms off the end — leaving the agent told "N
    // transforms move state, name them in the PR body" with no way to know which.
    const removedResources = Array.from(
      { length: 80 },
      (_, i) => `resource "aws_s3_bucket" "b${i}" {\n  bucket = "x${i}"\n}\n`,
    ).join("");
    const cwd = workspace({
      "versions.tf": AWS_V5,
      // a resource the pack removes outright → state_move: manual_import
      "legacy.tf": 'resource "aws_opsworks_instance" "old" {\n  stack_id = "s"\n}\n',
      "bulk.tf": removedResources,
    });

    const result = run(ctxFor(cwd));

    expect(result.applicable).toBe(true);
    expect(result.transforms_needing_human ?? 0).toBeGreaterThan(0);
    const reported = result.transforms ?? [];
    expect(reported.length).toBeLessThanOrEqual(60);
    // every needs-human entry appears before the first that isn't
    const firstSafe = reported.findIndex((t) => !t.needs_human);
    if (firstSafe !== -1) {
      expect(reported.slice(firstSafe).some((t) => t.needs_human)).toBe(false);
    }
    expect(reported.some((t) => t.needs_human)).toBe(true);
  });

  it("states the truncation instead of silently cutting the list", () => {
    const cwd = workspace({
      "versions.tf": CLOUDFLARE_V4,
      "main.tf": Array.from(
        { length: 70 },
        (_, i) => `resource "cloudflare_record" "r${i}" {\n  zone_id = "z"\n}\n`,
      ).join(""),
    });

    const result = run(ctxFor(cwd));

    // 70 resource sites + the pack's one unconditional advisory entry
    expect(result.matched_sites).toBe(71);
    expect(result.transforms?.length).toBe(60);
    expect(result.truncated).toContain("71");
  });
});

describe("terraform_provider_upgrade — honesty about what was corroborated", () => {
  it("marks entries unverified when no provider schema is installed", () => {
    // The workspace was never `terraform init`-ed, so nothing could be checked.
    // A pack claim nobody verified must not read the same as one that was.
    const cwd = workspace({
      "versions.tf": CLOUDFLARE_V4,
      "main.tf": 'resource "cloudflare_record" "a" {\n  zone_id = "z"\n}\n',
    });

    const result = run(ctxFor(cwd));

    expect(result.transforms?.every((t) => t.schema_agreement === "unverified")).toBe(true);
  });

  it("tells the agent a pack entry is a lead, and names the authoritative check", () => {
    const cwd = workspace({
      "versions.tf": CLOUDFLARE_V4,
      "main.tf": 'resource "cloudflare_record" "a" {\n  zone_id = "z"\n}\n',
    });

    const result = run(ctxFor(cwd));

    expect(result.note).toContain("LEAD, not a patch");
    expect(result.note).toContain("unknown_arguments");
  });

  it("defers to the vendor's own migration tool where one exists", () => {
    // Cloudflare ships tf-migrate; re-doing its work would be worse than using it.
    const cwd = workspace({
      "versions.tf": CLOUDFLARE_V4,
      "main.tf": 'resource "cloudflare_record" "a" {\n  zone_id = "z"\n}\n',
    });

    const result = run(ctxFor(cwd));

    expect(result.note).toContain("Run it FIRST");
  });

  it("warns explicitly that state-moving transforms must not be applied autonomously", () => {
    const cwd = workspace({
      "versions.tf": AWS_V5,
      "legacy.tf": 'resource "aws_opsworks_instance" "old" {\n  stack_id = "s"\n}\n',
    });

    const result = run(ctxFor(cwd));

    expect(result.note).toContain("Do not apply them autonomously");
    expect(result.note).toContain("needs-human");
  });
});
