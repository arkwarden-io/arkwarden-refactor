/**
 * M-B tier 1, the RESOLUTION half — real `terraform init` against a real git
 * remote, with the network removed.
 *
 * `mb-03` pins what the engine RECORDS about a `git::` source: kind, pin
 * status, ref kind. Provenance is a detector that reads strings and never
 * fetches, so that fixture proves the classification and nothing about whether
 * the sources RESOLVE — whether `terraform init` can reach the repo, whether
 * `//modules/bucket` lands in the right directory inside the package, whether
 * a tag and a same-named branch really fetch different code, and whether an
 * unreachable repo fails with a message naming the module rather than the
 * engine inventing an interface for it.
 *
 * Those need a git object store to exist at test time, and a fixture cannot
 * commit one. So this suite builds it: the fixture's `seed/` becomes a bare
 * repo with the refs `before/` names — a release tag, a commit SHA, a branch, a
 * branch that shares the tag's leaf name, an ambiguous `release-2024` — the
 * placeholder host in every source is rewritten to that repo's `file://` URL,
 * and terraform is asked to initialise the result. `file://` is a real git
 * transport: the same resolution path a `git::https://github.com/...` source
 * takes, minus the one dependency that would make this a function of the day.
 *
 * WHAT THE FIRST RUN FOUND, recorded because it changed the suite's shape:
 * Terraform refuses `?ref=refs/heads/<branch>` outright ("invalid ref"; go-getter
 * validates the ref before it ever reaches git) while accepting `refs/tags/…`
 * and every bare leaf. So the fully-qualified BRANCH row of mb-03 is a source a
 * customer cannot `init` at all. The classification stays right — `branch`,
 * unpinned, the safe reading of a string — but the resolution proof runs over
 * the six sources Terraform will fetch, and pins that row's outcome separately.
 *
 * OPT-IN via `INFRAWEAVER_PLAN_ORACLE=1`, like the plan oracles, and for the
 * same reason: it shells out to terraform and git. With the flag set and either
 * binary missing it throws rather than passing quietly.
 */

import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findExtractionCandidates } from "#app/mcp/moduleExtraction";
import { collectModuleProvenance } from "#app/mcp/terraform/refactor/provenance";
import { readFetchedGitModules } from "#app/mcp/terraform/refactor/workspace";
import { loadFixtures, provenanceExpectations, readTree } from "./contract.ts";
import { withoutCloudCredentials } from "./credentials.ts";
import { terraformAvailable } from "./plan.ts";

const FIXTURES = join(import.meta.dirname, "..", "fixtures");
const NAME = "mb-03-local-bare-git";
/** the host `before/` names. Nothing is ever fetched from it. */
const PLACEHOLDER_REPO = "file:///srv/modules/terraform-aws-s3.git";
/** the SHA `before/` names — 40 hex digits with no commit behind them, so the
 *  test swaps in the real one. */
const PLACEHOLDER_SHA = "4d5c0b3a2918e7f6d5c4b3a2918e7f6d5c4b3a29";
/** the one call Terraform will not fetch — see the header. */
const QUALIFIED_BRANCH = "bucket_qualified_branch";
const RESOLVABLE = [
  "bucket_ambiguous",
  "bucket_branch",
  "bucket_floating",
  "bucket_qualified_tag",
  "bucket_sha",
  "bucket_tagged",
];

const ENABLED = process.env.INFRAWEAVER_PLAN_ORACLE === "1";

function gitAvailable(): boolean {
  return spawnSync("git", ["--version"], { encoding: "utf-8" }).status === 0;
}

const READY = ENABLED && terraformAvailable() && gitAvailable();
if (ENABLED && !READY) {
  throw new Error(
    "INFRAWEAVER_PLAN_ORACLE=1 but `terraform` and/or `git` are not on PATH. Refusing to skip " +
      "silently — a resolution check that quietly runs against nothing is worse than one that is off.",
  );
}

const fixture = loadFixtures(FIXTURES, { planOracle: true }).find((f) => f.name === NAME);
if (!fixture) throw new Error(`${NAME} is missing from the corpus`);

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync(
    "git",
    ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { cwd, encoding: "utf-8" },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed:\n${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

function terraformInit(cwd: string): { status: number | null; output: string } {
  const r = spawnSync("terraform", ["init", "-no-color", "-input=false", "-backend=false"], {
    cwd,
    encoding: "utf-8",
    env: { ...withoutCloudCredentials(process.env), TF_IN_AUTOMATION: "1" },
    timeout: 300_000,
  });
  return { status: r.status, output: `${r.stdout}\n${r.stderr}` };
}

/** the `Dir` of every module in a root's fetch manifest, keyed by call name. */
function manifestDirs(root: string): Map<string, { source: string; dir: string }> {
  const raw = readFileSync(join(root, ".terraform", "modules", "modules.json"), "utf8");
  const mods = (JSON.parse(raw) as { Modules: { Key: string; Source: string; Dir: string }[] })
    .Modules;
  return new Map(
    mods.filter((m) => m.Key !== "").map((m) => [m.Key, { source: m.Source, dir: m.Dir }]),
  );
}

/** the `module "<name>" { … }` block of `hcl`, or null. Fixture-local: the
 *  blocks in mb-03 are flat and brace-free inside. */
function moduleBlock(hcl: string, name: string): string | null {
  return new RegExp(`module "${name}" \\{[^}]*\\}\\n`).exec(hcl)?.[0] ?? null;
}

describe.skipIf(!READY)("M-B resolution — `terraform init` against a local bare repo", () => {
  let work: string;
  /** `file://` URL of the bare repo, with no trailing slash. */
  let repoUrl: string;
  /** the commit the release tag points at — what replaces the placeholder SHA. */
  let tagSha: string;
  /** `before/`, resolved — with the one call Terraform refuses set aside. */
  let root: string;
  /** that one call, alone. */
  let qualified: string;
  let init: { status: number | null; output: string };
  const resolve = (s: string) =>
    s.split(PLACEHOLDER_REPO).join(repoUrl).split(PLACEHOLDER_SHA).join(tagSha);

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "infraweaver-git-"));

    // 1. the remote. main holds the seed; `v1.4.0` (tag) and `release-2024`
    //    (tag) point at that commit. `develop` adds a file and the BRANCH
    //    `v1.4.0` is put on develop's commit, so `refs/tags/v1.4.0` and
    //    `refs/heads/v1.4.0` name different code — which is the whole reason
    //    mb-03 records them with opposite verdicts.
    const seed = join(work, "seed");
    cpSync(join(fixture!.dir, "seed"), seed, { recursive: true });
    git(seed, "init", "-q", "-b", "main");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "release 1.4.0");
    tagSha = git(seed, "rev-parse", "HEAD");
    git(seed, "tag", "v1.4.0");
    git(seed, "tag", "release-2024");
    git(seed, "checkout", "-q", "-b", "develop");
    writeFileSync(
      join(seed, "modules", "bucket", "variant.tf"),
      'output "variant" {\n  value = "develop"\n}\n',
    );
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "develop: add variant output");
    git(seed, "branch", "v1.4.0", "develop");
    git(seed, "checkout", "-q", "main");
    const bare = join(work, "terraform-aws-s3.git");
    git(work, "clone", "-q", "--bare", seed, bare);
    repoUrl = pathToFileURL(bare).href;

    // 2. the tree, with the placeholder host and SHA swapped for the real ones.
    //    Every other byte of `before/` is exactly what the fixture commits —
    //    except the `refs/heads/` call, which moves to its own root.
    root = join(work, "root");
    qualified = join(work, "qualified");
    mkdirSync(root);
    mkdirSync(qualified);
    for (const f of fixture!.before) {
      const hcl = resolve(f.hcl);
      const block = moduleBlock(hcl, QUALIFIED_BRANCH);
      if (!block) throw new Error(`${f.path}: expected a module "${QUALIFIED_BRANCH}" block`);
      writeFileSync(join(root, f.path), hcl.replace(block, ""));
      writeFileSync(join(qualified, f.path), block);
    }

    init = terraformInit(root);
  }, 300_000);

  afterAll(() => {
    if (work) rmSync(work, { recursive: true, force: true });
  });

  it("initialises: every fetchable git:: source resolves without the network", () => {
    expect(init.status, init.output).toBe(0);
  });

  it("puts each `//modules/bucket` package subdir where the manifest says it is", () => {
    const dirs = manifestDirs(root);
    expect([...dirs.keys()].sort()).toEqual(RESOLVABLE);
    for (const [key, { dir }] of dirs) {
      // the `//subdir` selector, resolved INSIDE the fetched package — not the
      // package root, and not a path outside `.terraform/modules/`.
      expect(dir, key).toBe(`.terraform/modules/${key}/modules/bucket`);
      expect(existsSync(join(root, dir, "main.tf")), `${key}: main.tf at ${dir}`).toBe(true);
    }
  });

  it("the engine's fetched-module reader sees exactly those, by their verbatim source", () => {
    const fetched = readFetchedGitModules(root);
    const declared = collectModuleProvenance(readTree(root))
      .filter((p) => p.name !== QUALIFIED_BRANCH)
      .map((p) => p.source)
      .sort();
    expect(declared).toHaveLength(RESOLVABLE.length);
    expect([...fetched.bySource.keys()].sort()).toEqual(declared);
    // and it read module CONTENT, not just a manifest — this is what lets a
    // catalogue git module be matched by real signature instead of by name.
    expect(fetched.files.some((f) => f.path.endsWith("/modules/bucket/main.tf"))).toBe(true);
  });

  it("each ref spelling fetched the code its classification implies", () => {
    const dirs = manifestDirs(root);
    const variant = (key: string) => existsSync(join(root, dirs.get(key)!.dir, "variant.tf"));
    // release-tag family: the commit `v1.4.0` points at, in three spellings.
    // `bucket_tagged` is the sharp one — a BRANCH named `v1.4.0` also exists in
    // this remote, on different code, and Terraform still fetched the tag. The
    // engine's "a semver leaf is a tag" reading matches what git actually does.
    expect(variant("bucket_tagged")).toBe(false);
    expect(variant("bucket_qualified_tag")).toBe(false);
    expect(variant("bucket_sha")).toBe(false);
    // a branch: different code, as recorded (`branch`, unpinned).
    expect(variant("bucket_branch")).toBe(true);
    // no ref: whatever the remote's default branch holds — main, here.
    expect(variant("bucket_floating")).toBe(false);
    // `release-2024` is a TAG in this remote. The engine recorded it `unknown`
    // and unpinned because a string cannot tell; the fetch shows what it was,
    // which is exactly the network-shaped answer the detector refuses to guess.
    expect(variant("bucket_ambiguous")).toBe(false);
  });

  it("`?ref=refs/heads/<branch>` is never silently the tag: Terraform refuses it, or fetches the branch", () => {
    // The row the first run moved out of the main tree. Terraform 1.15 refuses
    // the spelling outright ("invalid ref"); an older or newer go-getter that
    // accepted it would have to land on the BRANCH's code. The one outcome the
    // classification cannot survive — the fully-qualified branch quietly
    // resolving to the tag — is the one this asserts against, whichever way the
    // installed Terraform goes.
    const result = terraformInit(qualified);
    if (result.status === 0) {
      const dir = manifestDirs(qualified).get(QUALIFIED_BRANCH)?.dir;
      expect(dir, result.output).toBeDefined();
      expect(
        existsSync(join(qualified, dir!, "variant.tf")),
        "fetched the tag, not the branch",
      ).toBe(true);
    } else {
      expect(result.output).toContain(QUALIFIED_BRANCH);
      expect(result.output).toMatch(/invalid ref|refs\/heads\/v1\.4\.0/);
    }
  });

  it("resolving changes nothing about what the engine records — the pin rule is about the ref, not the host", () => {
    // the same seven-row table mb-03 declares, against the REWRITTEN trees: a
    // real path, a real SHA, and the fetched packages sitting under `.terraform/`.
    const want = provenanceExpectations(NAME, fixture!.contract) ?? [];
    expect(want.length).toBe(7);
    const actual = [
      ...collectModuleProvenance(readTree(root)),
      ...collectModuleProvenance(readTree(qualified)),
    ];
    for (const w of want) {
      const source = resolve(w.source);
      const got = actual.find((p) => p.source === source);
      expect(got, `no provenance for ${source}`).toBeDefined();
      expect(got?.kind).toBe(w.kind);
      expect(got?.pinned, `${source} — pin status`).toBe(w.pinned);
      expect(got?.ref_kind).toBe(w.ref_kind);
    }
  });

  it("an unreachable repo fails naming the module — and nothing is read that was never fetched", () => {
    const missing = join(work, "missing");
    mkdirSync(missing);
    const gone = pathToFileURL(join(work, "does-not-exist.git")).href;
    writeFileSync(
      join(missing, "main.tf"),
      [
        'module "bucket_tagged" {',
        `  source = "git::${gone}//modules/bucket?ref=v1.4.0"`,
        "",
        '  name = "tagged"',
        "}",
        "",
      ].join("\n"),
    );
    const result = terraformInit(missing);
    expect(result.status, "init must FAIL against a repo that does not exist").not.toBe(0);
    // actionable: the message names the call and the source it could not reach.
    expect(result.output).toContain("bucket_tagged");
    expect(result.output).toContain(gone);
    // and the engine reads nothing: no manifest, no files, no signature — so a
    // catalogue match for this module falls back to "by NAME only", never to an
    // interface invented from thin air.
    const fetched = readFetchedGitModules(missing);
    expect(fetched.files).toEqual([]);
    expect(fetched.bySource.size).toBe(0);
    expect(() => findExtractionCandidates(missing, undefined)).not.toThrow();
  });
});

describe.skipIf(READY)("M-B resolution", () => {
  it("is off — set INFRAWEAVER_PLAN_ORACLE=1 with terraform and git on PATH to run it", () => {
    expect(ENABLED).toBe(false);
  });
});
