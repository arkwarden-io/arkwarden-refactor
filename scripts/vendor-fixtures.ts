/**
 * Vendor upstream Terraform fixture corpora into `test/fixtures/vendor/`.
 *
 * WHY VENDOR RATHER THAN CLONE AT TEST TIME. Upstream repositories get archived,
 * force-pushed and occasionally DMCA'd, and GitHub rate-limits unauthenticated
 * clones from the shared IPs CI runners use. A corpus fetched at test time makes
 * the test result a function of the day. Every file here is copied once, at a
 * PINNED COMMIT, and committed.
 *
 * WHY NOTHING IS MODIFIED. The whole value of these trees is that they are
 * upstream ground truth — expert-authored input→output pairs we did not write.
 * Injecting SPDX headers would change the bytes and quietly weaken exactly that
 * property, and could not be done consistently anyway (a `.json` plan cannot
 * carry a comment). Provenance lives in `PROVENANCE.toml` instead, with a
 * SHA-256 per file, which makes "unmodified" CHECKABLE rather than asserted —
 * `provenance.test.ts` verifies every hash on every run.
 *
 * Licence posture: MIT, MPL-2.0 and one Apache-2.0 source. MIT and Apache-2.0
 * are satisfied by shipping the upstream LICENSE (the Apache source ships no
 * NOTICE, so §4(d) is a non-event); MPL-2.0 is file-level copyleft that imposes
 * nothing on a private tree and requires notices be preserved, which is exactly
 * what "copy verbatim, keep the LICENSE" does. Apache-2.0 §4(b) — the clause
 * that would require a per-file "this file was changed" statement — does not
 * arise: nothing is changed. If an Apache-2.0 source is ever MODIFIED, that
 * clause has to be handled then.
 *
 * Usage: `node scripts/vendor-fixtures.ts [id ...]`  (no args = every source)
 */

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

interface Source {
  /** directory name under `test/fixtures/vendor/`. */
  id: string;
  owner: string;
  repo: string;
  /** the pinned COMMIT sha. Never a branch, never a tag name — a tag can move. */
  commit: string;
  /** human note recording what the commit corresponds to. */
  ref: string;
  /** path within the upstream repo whose subtree is copied. */
  upstreamPath: string;
  spdx: string;
  /** upstream licence file path (repo-relative). */
  licensePath: string;
  /** what this corpus is for, copied into PROVENANCE.toml. */
  purpose: string;
  /** keep a blob? Paths are relative to `upstreamPath`. */
  include?: (path: string) => boolean;
  /** why anything is left out, copied into PROVENANCE.toml. */
  omitted?: string;
}

const SOURCES: Source[] = [
  {
    id: "gruntwork-io-terragrunt",
    owner: "gruntwork-io",
    repo: "terragrunt",
    commit: "27f01f0d9b34f7dfb64e195922f20bb774b703d5",
    ref: "main @ 2026-08-21",
    upstreamPath: "docs/src/fixtures/terralith-to-terragrunt/walkthrough",
    spdx: "MIT",
    licensePath: "LICENSE.txt",
    purpose:
      "The single best public input→expected pair for our transformation. step-1 is a flat 11-resource monolith; step-2 is the same infrastructure split into catalog/modules/{s3,ddb,iam,lambda} with a HAND-WRITTEN live/moved.tf covering every relocation. steps 3-4 add a second environment.",
    include: (p) => /^step-[1-4]-/.test(p),
    omitted:
      "steps 5-8 — they introduce Terragrunt-specific HCL (terragrunt.hcl, stacks), which is a different language surface from the Terraform we refactor.",
  },
  {
    id: "hashicorp-terraform-configupgrade",
    owner: "hashicorp",
    repo: "terraform",
    commit: "ff2f9bef36189b28f5e3a91dd6cdb39c2ffdcbe0",
    ref: "tag v0.12.31 (annotated tag 93d1b19 → this commit)",
    upstreamPath: "configs/configupgrade/testdata",
    spdx: "MPL-2.0",
    licensePath: "LICENSE",
    purpose:
      "The reference implementation's own HCL1→HCL2 conformance suite: input/→want/ golden pairs whose case names map almost one-to-one onto the M-D standards rules (interp-naked, variable-type, funcs-replaced, traversals, provisioner), plus already-upgraded/ as a don't-touch negative.",
    omitted:
      "nothing from this subtree. NOTE the pin: this directory was DELETED in v0.13 and is invisible to code search, so it exists only at this tag. v0.12.31 predates the BUSL relicence (the boundary is v1.6.0), so this content is MPL-2.0.",
  },
  {
    id: "hashicorp-terraform-json",
    owner: "hashicorp",
    repo: "terraform-json",
    commit: "5a1ca9230975ec15a9885e4a35b755646fda3028",
    ref: "main @ 2026-08-21",
    upstreamPath: "testdata/no_changes",
    spdx: "MPL-2.0",
    licensePath: "LICENSE",
    purpose:
      "The only public full quad: .tf + state + an all-no-op plan. It ships a deliberate trap — output_changes contains create actions while every resource_change is no-op — which is a regression test that our no-op assertion is scoped to resource_changes and does not read outputs as infrastructure change.",
    include: (p) => p !== "schemas.json",
    omitted:
      "schemas.json (~1 MB of provider schema). Nothing here needs it, and it would dominate the repo's fixture weight.",
  },
  {
    id: "opentofu-opentofu-moved",
    owner: "opentofu",
    repo: "opentofu",
    commit: "ea901e190dd428964e98edc5de8092f690cc3054",
    ref: "main @ 2026-08-21",
    upstreamPath: "testing/equivalence-tests/outputs",
    spdx: "MPL-2.0",
    licensePath: "LICENSE",
    purpose:
      "Move semantics under a licence we can actually use: moved_simple, moved_with_drift, moved_with_refresh_only and moved_with_update. These are the assertions for 'a moved resource carries previous_address', which is what distinguishes a clean relocation from the engine having done nothing.",
    include: (p) => p.startsWith("moved_"),
    omitted:
      "the other ~45 scenario directories — they exercise plan rendering of value types, not move semantics.",
  },
  {
    id: "terraform-aws-modules-terraform-aws-iam",
    owner: "terraform-aws-modules",
    repo: "terraform-aws-iam",
    commit: "ba3fd6ded6911e0454092147fe3704171cc05e00",
    ref: "tag v6.8.1",
    upstreamPath: "modules/iam-policy",
    spdx: "Apache-2.0",
    licensePath: "LICENSE",
    purpose:
      "The M-C positive case: the one public registry module surveyed that can reach zero-change on adoption — a single aws_iam_policy behind count = var.create ? 1 : 0, no default extras, no data sources. mc-02 adopts it from the registry at exactly this version; this copy pins what that version's body IS, so a drift in the registry artefact is distinguishable from a drift in the engine.",
    omitted: "nothing from this subtree.",
  },
];

const ROOT = join(import.meta.dirname, "..");
const VENDOR = join(ROOT, "test", "fixtures", "vendor");
const TOKEN = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? "";

async function api<T>(path: string): Promise<T> {
  const res = await fetch(`https://api.github.com/${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}),
    },
  });
  if (!res.ok) throw new Error(`GET ${path} → ${res.status} ${res.statusText}`);
  return (await res.json()) as T;
}

/** Raw bytes at a pinned commit. Returned as a Buffer and written unchanged —
 *  no text decoding, so line endings survive exactly as upstream wrote them. */
async function raw(s: Source, path: string): Promise<Buffer> {
  const url = `https://raw.githubusercontent.com/${s.owner}/${s.repo}/${s.commit}/${path}`;
  const res = await fetch(url, TOKEN ? { headers: { authorization: `Bearer ${TOKEN}` } } : {});
  if (!res.ok) throw new Error(`GET ${url} → ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** minimal TOML string escape — enough for the values we emit. */
const toml = (v: string) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

async function vendor(s: Source, today: string): Promise<void> {
  console.log(`\n» ${s.id}  (${s.owner}/${s.repo} @ ${s.commit.slice(0, 12)})`);
  const tree = await api<{
    tree: { path: string; type: string; size?: number }[];
    truncated: boolean;
  }>(
    `repos/${s.owner}/${s.repo}/git/trees/${s.commit}:${encodeURIComponent(s.upstreamPath)}?recursive=1`,
  );
  if (tree.truncated) throw new Error(`${s.id}: upstream tree was truncated — narrow upstreamPath`);

  const blobs = tree.tree
    .filter((t) => t.type === "blob")
    .map((t) => t.path)
    .filter((p) => s.include?.(p) ?? true)
    .sort();
  if (blobs.length === 0) throw new Error(`${s.id}: include filter matched nothing`);

  const dest = join(VENDOR, s.id);
  // Bounded concurrency: a few hundred sequential round-trips takes minutes and
  // the corpora are small, so fetch in parallel but stay well clear of secondary
  // rate limits. Records are written back by index so the manifest order stays
  // deterministic regardless of completion order.
  const records: { path: string; sha256: string; bytes: number }[] = new Array(blobs.length);
  const CONCURRENCY = 12;
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < blobs.length; i = next++) {
      const rel = blobs[i]!;
      const bytes = await raw(s, `${s.upstreamPath}/${rel}`);
      const out = join(dest, "tree", rel);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, bytes);
      records[i] = { path: rel, sha256: sha256(bytes), bytes: bytes.length };
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, blobs.length) }, worker));

  const licence = await raw(s, s.licensePath);
  writeFileSync(join(dest, "LICENSE"), licence);

  const total = records.reduce((n, r) => n + r.bytes, 0);
  const lines = [
    "# Provenance for a VENDORED upstream corpus. Generated by",
    "# `node scripts/vendor-fixtures.ts` — do not hand-edit, and do not edit the",
    "# files under `tree/`: every one is verified against the hashes below by",
    "# `test/fixtures/vendor/provenance.test.ts`.",
    "",
    "[source]",
    `id = ${toml(s.id)}`,
    `repository = ${toml(`https://github.com/${s.owner}/${s.repo}`)}`,
    `commit = ${toml(s.commit)}`,
    `ref = ${toml(s.ref)}`,
    `upstream_path = ${toml(s.upstreamPath)}`,
    `spdx_license = ${toml(s.spdx)}`,
    `license_file = ${toml(s.licensePath)}`,
    `retrieved = ${toml(today)}`,
    "modified = false",
    "",
    "[content]",
    `purpose = ${toml(s.purpose)}`,
    `omitted = ${toml(s.omitted ?? "nothing")}`,
    `file_count = ${records.length}`,
    `total_bytes = ${total}`,
    "",
    ...records.flatMap((r) => [
      "[[files]]",
      `path = ${toml(r.path)}`,
      `sha256 = ${toml(r.sha256)}`,
      `bytes = ${r.bytes}`,
      "",
    ]),
  ];
  writeFileSync(join(dest, "PROVENANCE.toml"), `${lines.join("\n").trimEnd()}\n`);
  console.log(`  ${records.length} file(s), ${(total / 1024).toFixed(1)} KiB + LICENSE`);
}

const wanted = process.argv.slice(2);
const selected = wanted.length > 0 ? SOURCES.filter((s) => wanted.includes(s.id)) : SOURCES;
if (selected.length === 0) {
  console.error(`no source matched. known ids: ${SOURCES.map((s) => s.id).join(", ")}`);
  process.exit(1);
}
const today = new Date().toISOString().slice(0, 10);
for (const s of selected) await vendor(s, today);
console.log(`\n» vendored ${selected.length} source(s) into test/fixtures/vendor/`);
