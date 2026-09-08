/**
 * Vendored-corpus integrity.
 *
 * These trees are only worth having because we did not write them. That claim is
 * cheap to make and easy to erode — a stray formatter run, a "harmless" lint fix,
 * a merge that resolves the wrong way — so it is checked rather than asserted:
 * every file's SHA-256 was recorded at vendoring time, and every one is
 * re-verified here.
 *
 * A failure means either the file changed (revert it) or the manifest is stale
 * (re-run `node scripts/vendor-fixtures.ts <id>`). It does NOT mean "update the
 * hash to match" — that is the one fix that defeats the purpose.
 *
 * The suite also pins the two content claims the corpus was chosen for, because
 * a corpus that silently stops containing what it was chosen for is worse than
 * no corpus: it reads as coverage.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isNoOpPlan, parseTerraformPlanFile } from "#app/mcp/terraform/plan";
import { parseMovedBlocks } from "#app/mcp/terraform/refactor/movedBlocks";

const VENDOR = import.meta.dirname;

const sources = readdirSync(VENDOR, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

/** the fields provenance.toml records per file. Parsed with a deliberately dumb
 *  line reader rather than a TOML dependency — the file is machine-written and
 *  the shape is fixed, so a parser would be more surface than the job needs. */
function manifest(dir: string): { path: string; sha256: string; bytes: number }[] {
  const text = readFileSync(join(VENDOR, dir, "PROVENANCE.toml"), "utf8");
  const out: { path: string; sha256: string; bytes: number }[] = [];
  let current: Partial<{ path: string; sha256: string; bytes: number }> = {};
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "[[files]]") {
      current = {};
      continue;
    }
    const m = /^(path|sha256|bytes)\s*=\s*(.+)$/.exec(line.trim());
    if (!m) continue;
    const [, key, rawValue] = m;
    const value = rawValue!.replace(/^"(.*)"$/, "$1");
    if (key === "bytes") current.bytes = Number(value);
    else if (key === "path") current.path = value;
    else current.sha256 = value;
    if (current.path && current.sha256 && current.bytes !== undefined) {
      out.push(current as { path: string; sha256: string; bytes: number });
      current = {};
    }
  }
  return out;
}

describe("vendored corpora", () => {
  it("has sources to verify", () => {
    expect(sources.length).toBeGreaterThan(0);
  });

  it.each(sources)("%s ships its upstream LICENSE and a manifest", (dir) => {
    expect(existsSync(join(VENDOR, dir, "LICENSE"))).toBe(true);
    expect(existsSync(join(VENDOR, dir, "PROVENANCE.toml"))).toBe(true);
    const toml = readFileSync(join(VENDOR, dir, "PROVENANCE.toml"), "utf8");
    // a pinned 40-char commit, never a branch or tag name — a tag can move.
    expect(toml).toMatch(/^commit = "[0-9a-f]{40}"$/m);
    expect(toml).toMatch(/^spdx_license = "(MIT|MPL-2\.0|Apache-2\.0|BSD-3-Clause|CC0-1\.0)"$/m);
    expect(toml).toMatch(/^modified = false$/m);
  });

  it.each(sources)("%s is byte-identical to what was vendored", (dir) => {
    const files = manifest(dir);
    expect(files.length).toBeGreaterThan(0);
    const drifted: string[] = [];
    for (const f of files) {
      const full = join(VENDOR, dir, "tree", f.path);
      if (!existsSync(full)) {
        drifted.push(`${f.path}: MISSING`);
        continue;
      }
      const bytes = readFileSync(full);
      const actual = createHash("sha256").update(bytes).digest("hex");
      if (actual !== f.sha256) {
        drifted.push(
          `${f.path}: sha256 ${actual.slice(0, 12)} ≠ manifest ${f.sha256.slice(0, 12)}`,
        );
      }
    }
    // if this fails: revert the file, or re-vendor. Never edit the hash.
    expect(drifted).toEqual([]);
  });
});

describe("the corpora still contain what they were chosen for", () => {
  it("terragrunt: an 11-resource monolith and an 11-block moved.tf", () => {
    const root = join(VENDOR, "gruntwork-io-terragrunt", "tree");
    const live = join(root, "step-1-starting-the-terralith", "live");
    const resources = readdirSync(live)
      .filter((f) => f.endsWith(".tf"))
      .flatMap((f) => [...readFileSync(join(live, f), "utf8").matchAll(/^resource\s+"/gm)]);
    expect(resources).toHaveLength(11);

    const moved = parseMovedBlocks(
      readFileSync(join(root, "step-2-refactoring", "live", "moved.tf"), "utf8"),
    );
    expect(moved).toHaveLength(11);
    // every relocation goes root → module, which is our transformation exactly.
    expect(moved.every((m) => !m.from.startsWith("module.") && m.to.startsWith("module."))).toBe(
      true,
    );
  });

  it("terraform-json: the output_changes trap is intact, and isNoOpPlan survives it", () => {
    const plan = parseTerraformPlanFile(
      readFileSync(join(VENDOR, "hashicorp-terraform-json", "tree", "plan.json"), "utf8"),
    );
    // the trap: outputs claim `create` while every resource is a no-op. A check
    // scoped to the whole document rather than to resource_changes fails here.
    expect(plan.resourceChanges.length).toBeGreaterThan(0);
    expect(plan.resourceChanges.every((rc) => rc.actions.join() === "no-op")).toBe(true);
    expect(isNoOpPlan(plan)).toBe(true);
  });

  it("opentofu: every moved_* scenario is present", () => {
    const dirs = readdirSync(join(VENDOR, "opentofu-opentofu-moved", "tree")).sort();
    expect(dirs).toEqual([
      "moved_simple",
      "moved_with_drift",
      "moved_with_refresh_only",
      "moved_with_update",
    ]);
  });

  it("iam-policy: one resource, gated only by `create`, so adoption can reach zero-change", () => {
    // The property mc-02 rests on. Every other registry module surveyed adds
    // resources at default settings (a public-policy attachment, default
    // security groups, a time_sleep), which makes adoption an ALTERATION that
    // no moved block can make a pure move. This one declares exactly one
    // resource, and its only meta-argument is a `create` switch that defaults
    // on — so `moved { to = module.x.aws_iam_policy.policy[0] }` is the whole
    // relocation. If upstream ever grows a second resource or a data source,
    // this fails and mc-02's `proposed-unproven` stops being the conservative
    // verdict for a change that actually is a pure move.
    const root = join(VENDOR, "terraform-aws-modules-terraform-aws-iam", "tree");
    const tf = readdirSync(root)
      .filter((f) => f.endsWith(".tf"))
      .map((f) => readFileSync(join(root, f), "utf8"))
      .join("\n");
    expect(
      [...tf.matchAll(/^resource\s+"([^"]+)"\s+"([^"]+)"/gm)].map((m) => `${m[1]}.${m[2]}`),
    ).toEqual(["aws_iam_policy.policy"]);
    expect([...tf.matchAll(/^data\s+"/gm)]).toHaveLength(0);
    expect(tf).toMatch(/^\s*count\s*=\s*var\.create \? 1 : 0/m);
    expect(tf).toMatch(/variable "create" \{[^}]*default\s*=\s*true/s);
  });

  it("configupgrade: input→want golden pairs, plus the don't-touch negative", () => {
    const root = join(VENDOR, "hashicorp-terraform-configupgrade", "tree");
    expect(existsSync(join(root, "already-upgraded"))).toBe(true);
    const cases = readdirSync(join(root, "valid"));
    expect(cases.length).toBeGreaterThan(20);
    // each case is a pair; without both halves it is not a golden test.
    const complete = cases.filter(
      (c) =>
        existsSync(join(root, "valid", c, "input")) && existsSync(join(root, "valid", c, "want")),
    );
    expect(complete.length).toBe(cases.length);
  });
});
