import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Unwrap the ToolResult envelope so tests assert on the raw object a tool
// returns instead of decoding the encoded MCP text content.
vi.mock("#app/mcp/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/shared")>();
  return {
    ...actual,
    execute: <T, R>(fn: (params: T) => Promise<R>): ((params: T) => Promise<R>) => fn,
  };
});

import type { LocalToolContext } from "#app/mcp/localContext";
import {
  clusterResources,
  findExtractionCandidates,
  ModuleExtractionCandidatesTool,
  matchCluster,
  parseResourceBlocks,
  serviceKeywords,
} from "#app/mcp/moduleExtraction";

const tempDirs: string[] = [];

function makeDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-extract-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const res = (resourceType: string, name: string) => ({
  type: resourceType,
  name,
});

describe("parseResourceBlocks", () => {
  it("parses resource headers and ignores nested braces + other block kinds", () => {
    const hcl = `
resource "aws_s3_bucket" "logs" {
  tags = { Name = "logs" }
}
data "aws_caller_identity" "me" {}
module "vpc" { source = "./modules/vpc" }
resource "aws_s3_bucket_versioning" "logs" {
  versioning_configuration { status = "Enabled" }
}
`;
    expect(parseResourceBlocks(hcl)).toEqual([
      res("aws_s3_bucket", "logs"),
      res("aws_s3_bucket_versioning", "logs"),
    ]);
  });
});

describe("clusterResources", () => {
  it("clusters by shared name prefix (≥3 members)", () => {
    const clusters = clusterResources("main.tf", [
      res("aws_s3_bucket", "logs_bucket"),
      res("aws_s3_bucket_versioning", "logs_versioning"),
      res("aws_s3_bucket_public_access_block", "logs_pab"),
      res("aws_instance", "web"),
    ]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]).toMatchObject({ file: "main.tf", name_prefix: "logs" });
    expect(clusters[0]?.resource_types).toEqual([
      "aws_s3_bucket",
      "aws_s3_bucket_public_access_block",
      "aws_s3_bucket_versioning",
    ]);
  });

  it("falls back to a whole-file cluster for a cohesive multi-type file", () => {
    const clusters = clusterResources("net.tf", [
      res("aws_vpc", "main"),
      res("aws_subnet", "a"),
      res("aws_subnet", "b"),
      res("aws_route_table", "rt"),
      res("aws_internet_gateway", "igw"),
    ]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]).toMatchObject({ file: "net.tf", name_prefix: null });
  });

  it("ignores small files and single-type piles", () => {
    expect(
      clusterResources("a.tf", [res("aws_s3_bucket", "x"), res("aws_s3_bucket", "y")]),
    ).toEqual([]);
    expect(
      clusterResources("b.tf", [
        res("aws_instance", "a1"),
        res("aws_instance", "b2"),
        res("aws_instance", "c3"),
        res("aws_instance", "d4"),
      ]),
    ).toEqual([]);
  });
});

describe("serviceKeywords / matchCluster", () => {
  it("derives service keywords without provider prefixes", () => {
    expect(serviceKeywords("aws_s3_bucket")).toEqual(["s3", "bucket"]);
    expect(serviceKeywords("google_storage_bucket")).toEqual(["storage", "bucket"]);
  });

  it("ranks a house-module signature match above a catalogue keyword match", () => {
    const cluster = {
      file: "main.tf",
      name_prefix: "logs",
      resources: [res("aws_s3_bucket", "logs"), res("aws_s3_bucket_versioning", "logs")],
      resource_types: ["aws_s3_bucket", "aws_s3_bucket_versioning"],
    };
    const candidates = matchCluster(
      cluster,
      [
        {
          dir: "modules/bucket",
          resourceTypes: ["aws_s3_bucket", "aws_s3_bucket_versioning"],
          requiredVariables: ["bucket_name"],
          // the module's OWN names for these — `this`, not the root's `logs`.
          resources: [
            { type: "aws_s3_bucket", name: "this", argNames: ["bucket"] },
            { type: "aws_s3_bucket_versioning", name: "this", argNames: ["bucket"] },
          ],
        },
      ],
      [
        {
          name: "s3-bucket",
          source: "terraform-aws-modules/s3-bucket/aws",
          version: "~> 4.0",
          kind: "registry",
        },
      ],
    );
    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toMatchObject({
      match: "resource_signature",
      source: "./modules/bucket",
      overlap: 1,
      required_variables: ["bucket_name"],
    });
    expect(candidates[1]).toMatchObject({
      match: "name_keyword",
      kind: "registry",
    });
    // Each candidate carries the moved-block mapping for adopting it — what the
    // agent copies. The `to` leaf is the MODULE's name for the resource (`this`),
    // not the root's (`logs`); using the root's produced a move to an address the
    // module never declares. The call name comes from the CLUSTER, so a root
    // adopting the same module twice is not told to name both calls the same.
    expect(candidates[0]?.expected_moves).toEqual([
      { from: "aws_s3_bucket.logs", to: "module.logs.aws_s3_bucket.this" },
      {
        from: "aws_s3_bucket_versioning.logs",
        to: "module.logs.aws_s3_bucket_versioning.this",
      },
    ]);
    expect(candidates[0]?.unmovable_addresses).toEqual([]);
    // A registry module's bodies are not in this repo, so its leaves cannot be
    // read: the mapping keeps the root's names as a template and says so with
    // `unmovable_addresses: null` — the same "not checked" signal as
    // `unmapped_attributes`.
    expect(candidates[1]?.expected_moves).toEqual([
      { from: "aws_s3_bucket.logs", to: "module.logs.aws_s3_bucket.logs" },
      {
        from: "aws_s3_bucket_versioning.logs",
        to: "module.logs.aws_s3_bucket_versioning.logs",
      },
    ]);
    expect(candidates[1]?.unmovable_addresses).toBeNull();
  });

  it("reports a resource the module cannot receive instead of inventing an address", () => {
    // The module implements the bucket but not its versioning. Emitting
    // `module.logs.aws_s3_bucket_versioning.<anything>` would be a `moved` block
    // pointing at a resource the module never declares — terraform rejects it,
    // and the agent has no way to know the mapping it was handed was fiction.
    const [candidate] = matchCluster(
      {
        file: "env/dev/main.tf",
        name_prefix: null,
        resources: [
          { type: "aws_s3_bucket", name: "logs" },
          { type: "aws_s3_bucket_versioning", name: "logs" },
        ],
        resource_types: ["aws_s3_bucket", "aws_s3_bucket_versioning"],
      },
      [
        {
          dir: "modules/bucket",
          resourceTypes: ["aws_s3_bucket", "aws_s3_bucket_versioning"],
          requiredVariables: [],
          resources: [{ type: "aws_s3_bucket", name: "this", argNames: ["bucket"] }],
        },
      ],
      [],
    );
    expect(candidate?.expected_moves).toEqual([
      { from: "aws_s3_bucket.logs", to: "module.logs.aws_s3_bucket.this" },
    ]);
    expect(candidate?.unmovable_addresses).toEqual(["aws_s3_bucket_versioning.logs"]);
  });

  it("declines to guess when the module declares the type twice", () => {
    // Two buckets in the module: which one receives the root's is not derivable
    // from configuration, so it is reported rather than picked.
    const [candidate] = matchCluster(
      {
        file: "env/dev/main.tf",
        name_prefix: null,
        resources: [{ type: "aws_s3_bucket", name: "logs" }],
        resource_types: ["aws_s3_bucket"],
      },
      [
        {
          dir: "modules/pair",
          resourceTypes: ["aws_s3_bucket"],
          requiredVariables: [],
          resources: [
            { type: "aws_s3_bucket", name: "primary", argNames: [] },
            { type: "aws_s3_bucket", name: "replica", argNames: [] },
          ],
        },
      ],
      [],
    );
    expect(candidate?.expected_moves).toEqual([]);
    expect(candidate?.unmovable_addresses).toEqual(["aws_s3_bucket.logs"]);
  });

  it("drops candidates below the overlap floor", () => {
    const cluster = {
      file: "main.tf",
      name_prefix: null,
      resources: [res("aws_vpc", "x"), res("aws_subnet", "y"), res("aws_route_table", "z")],
      resource_types: ["aws_route_table", "aws_subnet", "aws_vpc"],
    };
    const candidates = matchCluster(
      cluster,
      [
        {
          dir: "modules/bucket",
          resourceTypes: ["aws_s3_bucket"],
          requiredVariables: [],
          resources: [],
        },
      ],
      [],
    );
    expect(candidates).toEqual([]);
  });
});

describe("matchCluster selection_reason", () => {
  const VPC_CLUSTER = {
    file: "env/dev/main.tf",
    name_prefix: null,
    resources: [
      { type: "aws_vpc", name: "main" },
      { type: "aws_subnet", name: "main" },
      { type: "aws_route_table", name: "main" },
    ],
    resource_types: ["aws_route_table", "aws_subnet", "aws_vpc"],
  };

  /** a house module declaring exactly the cluster's three types. */
  const house = (dir: string) => ({
    dir,
    resourceTypes: ["aws_route_table", "aws_subnet", "aws_vpc"],
    requiredVariables: [],
    resources: [
      { type: "aws_vpc", name: "this", argNames: [] },
      { type: "aws_subnet", name: "this", argNames: [] },
      { type: "aws_route_table", name: "this", argNames: [] },
    ],
  });

  it("states the basis and says so when there is nothing to compare against", () => {
    const [only] = matchCluster(VPC_CLUSTER, [house("modules/network")], []);
    expect(only?.selection_reason).toBe(
      "./modules/network declares 3 of the cluster's 3 resource type(s) itself " +
        "(signature overlap 1.00). Only candidate.",
    );
  });

  it("names the runner-up and the overlap that separated them", () => {
    const [top, second] = matchCluster(
      VPC_CLUSTER,
      [
        house("modules/network"),
        // covers the vpc and the subnet but not the route table — 2 of 3.
        {
          dir: "modules/partial",
          resourceTypes: ["aws_subnet", "aws_vpc"],
          requiredVariables: [],
          resources: [
            { type: "aws_vpc", name: "this", argNames: [] },
            { type: "aws_subnet", name: "this", argNames: [] },
          ],
        },
      ],
      [],
    );
    expect(top?.selection_reason).toContain(
      "Ranked above ./modules/partial, which covers 0.67 of the cluster against " +
        "this candidate's 1.00.",
    );
    // A candidate that did NOT win explains only itself — "why not this one" is
    // answered by the winner's clause, and repeating it on every row would make
    // the losing rows read as competing recommendations.
    expect(second?.selection_reason).toBe(
      "./modules/partial declares 2 of the cluster's 3 resource type(s) itself " +
        "(signature overlap 0.67).",
    );
  });

  it("separates an equal-overlap tie by what the match actually read", () => {
    const [top] = matchCluster(
      VPC_CLUSTER,
      [house("modules/vpc")],
      // every cluster type has a service keyword in this name, so the keyword
      // match also scores 1.00 — the tie the `match` test exists to break.
      [
        {
          name: "vpc-subnet-route-table",
          source: "terraform-aws-modules/vpc/aws",
          version: "~> 5.0",
          kind: "registry",
        },
      ],
    );
    expect(top?.selection_reason).toContain(
      "Tied on overlap with terraform-aws-modules/vpc/aws; ranked above it because a " +
        "resource-signature match reads the module's real resources while a name-keyword " +
        "match reads only its name.",
    );
  });

  it("admits an unbreakable tie rather than presenting the pick as considered", () => {
    // Both derive the name `vpc` from their last path segment and declare the
    // identical signature: nothing the detector can see separates them.
    const modules = [house("modules/legacy/vpc"), house("modules/network/vpc")];
    const [top] = matchCluster(VPC_CLUSTER, modules, []);

    expect(top?.selection_reason).toContain("INDISTINGUISHABLE from ./modules/network/vpc");
    expect(top?.selection_reason).toContain("stable but not meaningful");
    // the reason is pasted into the PR verbatim, so it speaks to the reviewer:
    // an instruction to the agent ("Say so in the PR") reached a live PR body.
    expect(top?.selection_reason).toContain("the reviewer's call");
    expect(top?.selection_reason).not.toMatch(/say so in the PR/i);

    // The point of the `source` tiebreak: the winner must not depend on the
    // order the filesystem walk handed the modules over in. Reversing the input
    // is the cheapest stand-in for a different host walking the tree.
    const [reversedTop] = matchCluster(VPC_CLUSTER, [...modules].reverse(), []);
    expect(reversedTop?.source).toBe(top?.source);
    expect(reversedTop?.source).toBe("./modules/legacy/vpc");
  });

  it("does not claim a keyword match read the module", () => {
    const [only] = matchCluster(
      VPC_CLUSTER,
      [],
      [
        {
          name: "vpc-subnet-route-table",
          source: "terraform-aws-modules/vpc/aws",
          version: "~> 5.0",
          kind: "registry",
        },
      ],
    );
    expect(only?.selection_reason).toContain("by NAME only — its resources were never read");
  });
});

describe("matchCluster — internal modules outrank a public-registry one (M-E precedence)", () => {
  const VPC_CLUSTER = {
    file: "env/dev/main.tf",
    name_prefix: null,
    resources: [
      { type: "aws_vpc", name: "main" },
      { type: "aws_subnet", name: "main" },
      { type: "aws_route_table", name: "main" },
    ],
    resource_types: ["aws_route_table", "aws_subnet", "aws_vpc"],
  };

  const entry = (source: string, name = "vpc-subnet-route-table") => ({
    name,
    source,
    version: null,
    kind: "registry" as const,
  });

  const PUBLIC = "terraform-aws-modules/vpc/aws";

  // Each of these ties the public module on overlap and on kind of match, so
  // before the provenance test the winner was whichever sorted first
  // ALPHABETICALLY — which the first row won by the letter "a" and the second
  // row lost by the letter "z". The rule was right by accident, half the time.
  it.each([
    ["HCP Terraform", "app.terraform.io/acme/vpc/aws"],
    ["a self-hosted registry sorting after the public one", "zcorp.jfrog.io/acme/vpc/aws"],
  ])("prefers the org's own registry module over the public one (%s)", (_label, internal) => {
    const [top, second] = matchCluster(VPC_CLUSTER, [], [entry(PUBLIC), entry(internal)]);
    expect(top?.source).toBe(internal);
    expect(second?.source).toBe(PUBLIC);
  });

  it("is stated as a provenance rule, not as an assessment of fit", () => {
    const [top] = matchCluster(
      VPC_CLUSTER,
      [],
      [entry(PUBLIC), entry("app.terraform.io/acme/vpc/aws")],
    );
    // The reviewer must not read this as "the internal module was judged
    // better" — nothing about the two modules' contents was compared, and
    // saying otherwise would be the same overstatement the keyword branch
    // exists to avoid.
    expect(top?.selection_reason).toContain("this module is the organisation's own");
    expect(top?.selection_reason).toContain(
      "provenance rule, not an assessment that the internal module is better",
    );
  });

  it("treats a git:: module from the org's repos as internal too", () => {
    const [top] = matchCluster(
      VPC_CLUSTER,
      [],
      [
        entry(PUBLIC),
        {
          name: "vpc-subnet-route-table",
          source: "git::https://github.com/acme/tf-modules//vpc?ref=v1.2.0",
          version: null,
          kind: "git",
        },
      ],
    );
    expect(top?.kind).toBe("git");
  });

  it("does NOT let provenance beat a better fit", () => {
    // The public module covers all three types; the internal one covers fewer.
    // Preferring the org's own module here would be preferring a WORSE refactor,
    // which is not what a catalogue expresses — overlap stays the first test.
    const [top] = matchCluster(
      VPC_CLUSTER,
      [],
      [entry(PUBLIC), entry("app.terraform.io/acme/vpc-only/aws", "vpc")],
    );
    expect(top?.source).toBe(PUBLIC);
  });

  it("does NOT let provenance beat a signature match", () => {
    // A house module's resources were actually read; the internal registry
    // module's were not. Reading beats provenance, exactly as it beats a public
    // keyword match.
    const [top] = matchCluster(
      VPC_CLUSTER,
      [
        {
          dir: "modules/network",
          resourceTypes: ["aws_route_table", "aws_subnet", "aws_vpc"],
          requiredVariables: [],
          resources: [
            { type: "aws_vpc", name: "this", argNames: [] },
            { type: "aws_subnet", name: "this", argNames: [] },
            { type: "aws_route_table", name: "this", argNames: [] },
          ],
        },
      ],
      [entry("app.terraform.io/acme/vpc/aws")],
    );
    expect(top?.source).toBe("./modules/network");
  });

  it("still falls through to source order between two internal modules", () => {
    // Provenance separates internal from public, never internal from internal —
    // so the INDISTINGUISHABLE branch has to survive it.
    const [top] = matchCluster(
      VPC_CLUSTER,
      [],
      [entry("b.example.com/acme/vpc/aws"), entry("a.example.com/acme/vpc/aws")],
    );
    expect(top?.source).toBe("a.example.com/acme/vpc/aws");
    expect(top?.selection_reason).toContain("INDISTINGUISHABLE");
  });

  it("counts an explicit registry.terraform.io host as public", () => {
    // `registry.terraform.io/terraform-aws-modules/vpc/aws` is the same module
    // as the bare form; a host-prefix check that only asked "is there a host"
    // would call it internal.
    const [top] = matchCluster(
      VPC_CLUSTER,
      [],
      [
        entry("registry.terraform.io/terraform-aws-modules/vpc/aws"),
        entry("app.terraform.io/acme/vpc/aws"),
      ],
    );
    expect(top?.source).toBe("app.terraform.io/acme/vpc/aws");
  });
});

const ROOT_TF = `
resource "aws_s3_bucket" "logs_bucket" { bucket = "x" }
resource "aws_s3_bucket_versioning" "logs_versioning" {
  bucket = aws_s3_bucket.logs_bucket.id
}
resource "aws_s3_bucket_public_access_block" "logs_pab" {
  bucket = aws_s3_bucket.logs_bucket.id
}
module "existing" { source = "./modules/bucket" }
`;

const HOUSE_MODULE_TF = `
variable "bucket_name" { type = string }
variable "tags" {
  type    = map(string)
  default = {}
}
resource "aws_s3_bucket" "this" { bucket = var.bucket_name }
resource "aws_s3_bucket_versioning" "this" { bucket = aws_s3_bucket.this.id }
resource "aws_s3_bucket_public_access_block" "this" { bucket = aws_s3_bucket.this.id }
`;

describe("findExtractionCandidates", () => {
  it("finds a cluster, matches the house module, and never re-extracts module dirs", () => {
    const cwd = makeDir({
      "main.tf": ROOT_TF,
      "modules/bucket/main.tf": HOUSE_MODULE_TF,
    });

    const found = findExtractionCandidates(cwd, undefined);

    expect(found).toHaveLength(1);
    // all three resources share the prefix, so the cluster covers the whole file.
    expect(found[0]?.cluster).toMatchObject({
      file: "main.tf",
      name_prefix: null,
    });
    expect(found[0]?.candidates[0]).toMatchObject({
      match: "resource_signature",
      source: "./modules/bucket",
      call_source: "./modules/bucket",
      overlap: 1,
      required_variables: ["bucket_name"],
    });
  });

  it("gives a house module's call_source relative to the cluster's root, not the repo", () => {
    // live: the editor wrote the repo-relative `source` into env/dev's module
    // block, which resolves to env/dev/modules/bucket — nowhere.
    const cwd = makeDir({
      "env/dev/main.tf": ROOT_TF,
      "modules/bucket/main.tf": HOUSE_MODULE_TF,
    });
    const found = findExtractionCandidates(cwd, undefined);
    expect(found[0]?.candidates[0]).toMatchObject({
      source: "./modules/bucket",
      call_source: "../../modules/bucket",
    });
  });

  // The house-module test is structural (a parameterised interface with no
  // provider of its own), not a `modules/` path-segment convention. The segment
  // reading is wrong in both directions, and each direction has its own failure.
  it("treats an environment root under modules/ as a ROOT, not a module", () => {
    const cwd = makeDir({
      // A root, despite the path: it configures its OWN provider. It also takes
      // variables, the way a real environment root does — which is why a
      // "has variables and resources under modules/" test misreads it.
      "infra/modules/prod/main.tf": [
        `provider "aws" { region = var.region }`,
        `variable "region" { type = string }`,
        ROOT_TF.replace(`module "existing" { source = "./modules/bucket" }`, ""),
      ].join("\n"),
    });

    const found = findExtractionCandidates(cwd, undefined);

    expect(found.length).toBeGreaterThan(0);
    expect(found[0]?.cluster.file).toBe("infra/modules/prod/main.tf");
    // and it must never be offered as somewhere to adopt INTO:
    expect(found.flatMap((f) => f.candidates).map((c) => c.source)).not.toContain(
      "./infra/modules/prod",
    );
  });

  it("finds a house module that is not under a modules/ segment", () => {
    const cwd = makeDir({
      "main.tf": ROOT_TF.replace(`module "existing" { source = "./modules/bucket" }`, ""),
      "tf-modules/bucket/main.tf": HOUSE_MODULE_TF,
    });

    const found = findExtractionCandidates(cwd, undefined);

    expect(found).toHaveLength(1);
    expect(found[0]?.candidates[0]).toMatchObject({
      match: "resource_signature",
      source: "./tf-modules/bucket",
    });
  });

  it("matches catalogue entries by service keyword when no house module fits", () => {
    const cwd = makeDir({
      "main.tf": ROOT_TF.replace(`module "existing" { source = "./modules/bucket" }`, ""),
    });

    const found = findExtractionCandidates(cwd, "terraform-aws-modules/s3-bucket/aws ~> 4.0");

    expect(found).toHaveLength(1);
    expect(found[0]?.candidates[0]).toMatchObject({
      match: "name_keyword",
      source: "terraform-aws-modules/s3-bucket/aws",
      version: "~> 4.0",
    });
  });

  const GIT_SOURCE = "git::https://github.com/acme/terraform-modules.git//bucket?ref=abc123";

  it("matches a git catalogue module by its REAL signature when init already fetched it", () => {
    const cwd = makeDir({
      "main.tf": ROOT_TF.replace(`module "existing" { source = "./modules/bucket" }`, ""),
      ".terraform/modules/modules.json": JSON.stringify({
        Modules: [
          { Key: "", Source: "", Dir: "." },
          { Key: "bucket", Source: GIT_SOURCE, Dir: ".terraform/modules/bucket/bucket" },
        ],
      }),
      ".terraform/modules/bucket/bucket/main.tf": HOUSE_MODULE_TF,
    });

    const found = findExtractionCandidates(cwd, GIT_SOURCE);

    expect(found).toHaveLength(1);
    const candidate = found[0]?.candidates[0];
    // no longer a keyword guess: the fetched content was read like a house
    // module — real overlap, real interface, real leaf names, real G5.
    expect(candidate).toMatchObject({
      match: "resource_signature",
      kind: "git",
      source: GIT_SOURCE,
      overlap: 1,
      required_variables: ["bucket_name"],
    });
    expect(candidate?.expected_moves).toEqual([
      { from: "aws_s3_bucket.logs_bucket", to: "module.this.aws_s3_bucket.this" },
      {
        from: "aws_s3_bucket_versioning.logs_versioning",
        to: "module.this.aws_s3_bucket_versioning.this",
      },
      {
        from: "aws_s3_bucket_public_access_block.logs_pab",
        to: "module.this.aws_s3_bucket_public_access_block.this",
      },
    ]);
    expect(candidate?.unmovable_addresses).toEqual([]);
    expect(candidate?.unmapped_attributes).toEqual([]);
  });

  it("falls back to keyword matching for a git module whose ref was never fetched", () => {
    const cwd = makeDir({
      "main.tf": ROOT_TF.replace(`module "existing" { source = "./modules/bucket" }`, ""),
    });
    const found = findExtractionCandidates(cwd, GIT_SOURCE);
    expect(found).toHaveLength(1);
    expect(found[0]?.candidates[0]).toMatchObject({
      match: "name_keyword",
      source: GIT_SOURCE,
      unmapped_attributes: null,
      unmovable_addresses: null,
    });
  });

  describe("an org: module read at its pinned tag", () => {
    const ORG_SOURCE = "git::https://github.com/acme/terraform-aws-bucket.git?ref=v1.2.0";
    const root = () =>
      makeDir({
        "main.tf": ROOT_TF.replace(`module "existing" { source = "./modules/bucket" }`, ""),
      });

    it("is matched by its REAL signature, not its name", () => {
      const found = findExtractionCandidates(
        root(),
        `bucket=${ORG_SOURCE}`,
        new Map([[ORG_SOURCE, HOUSE_MODULE_TF]]),
      );
      const candidate = found[0]?.candidates[0];
      // the same reading an init-fetched git module gets: real overlap, the
      // module's own required variables, its real leaf names, and the G5 check.
      expect(candidate).toMatchObject({
        match: "resource_signature",
        kind: "git",
        source: ORG_SOURCE,
        version: "v1.2.0",
        overlap: 1,
        required_variables: ["bucket_name"],
        unmovable_addresses: [],
        unmapped_attributes: [],
      });
      expect(candidate?.expected_moves[0]).toEqual({
        from: "aws_s3_bucket.logs_bucket",
        to: "module.this.aws_s3_bucket.this",
      });
    });

    it("reports what adopting it would DROP, now that its interface was read", () => {
      // The module's bucket takes no `force_destroy`; the root's does. Matched by
      // name this was `null` — not checked — and read as clean.
      const cwd = makeDir({
        "main.tf": ROOT_TF.replace(
          `{ bucket = "x" }`,
          `{\n  bucket        = "x"\n  force_destroy = true\n}`,
        ).replace(`module "existing" { source = "./modules/bucket" }`, ""),
      });
      const found = findExtractionCandidates(
        cwd,
        ORG_SOURCE,
        new Map([[ORG_SOURCE, HOUSE_MODULE_TF]]),
      );
      expect(found[0]?.candidates[0]?.unmapped_attributes).toEqual(["force_destroy"]);
    });

    it("stays a name-keyword match, NOT CHECKED, when its interface could not be read", () => {
      const found = findExtractionCandidates(root(), ORG_SOURCE, new Map());
      expect(found[0]?.candidates[0]).toMatchObject({
        match: "name_keyword",
        unmapped_attributes: null,
        unmovable_addresses: null,
      });
    });

    it("yields to what terraform init actually fetched for the same source", () => {
      // init's copy is what this tree resolves; the org read is only what the
      // module looked like when it was offered.
      const cwd = makeDir({
        "main.tf": ROOT_TF.replace(`module "existing" { source = "./modules/bucket" }`, ""),
        ".terraform/modules/modules.json": JSON.stringify({
          Modules: [
            { Key: "", Source: "", Dir: "." },
            { Key: "bucket", Source: ORG_SOURCE, Dir: ".terraform/modules/bucket" },
          ],
        }),
        ".terraform/modules/bucket/main.tf": HOUSE_MODULE_TF,
      });
      const drifted = `variable "name" { type = string }\nresource "aws_s3_bucket" "main" {}`;
      const found = findExtractionCandidates(cwd, ORG_SOURCE, new Map([[ORG_SOURCE, drifted]]));
      expect(found[0]?.candidates[0]).toMatchObject({
        match: "resource_signature",
        required_variables: ["bucket_name"],
        overlap: 1,
      });
    });

    it("is still matched by its name when its own resources say nothing and it calls others", () => {
      const unrelated = 'resource "random_id" "suffix" { byte_length = 4 }\n';
      const wrapper = `${unrelated}module "bucket" { source = "./modules/bucket" }\n`;
      const matchOf = (text: string) =>
        findExtractionCandidates(root(), ORG_SOURCE, new Map([[ORG_SOURCE, text]]))[0]
          ?.candidates[0]?.match;
      expect(matchOf(wrapper)).toBe("name_keyword");
      expect(matchOf(unrelated)).toBeUndefined();
    });

    it("reaches the tool from toolState, where the Action layer leaves it", async () => {
      const ctx = {
        payload: { cwd: root(), moduleCatalogue: ORG_SOURCE },
        toolState: { orgModuleHcl: new Map([[ORG_SOURCE, HOUSE_MODULE_TF]]) },
        tmpdir: makeDir(),
      } as unknown as LocalToolContext;
      const fn = ModuleExtractionCandidatesTool(ctx).execute as (
        p: Record<string, unknown>,
      ) => Promise<{ candidates: { candidates: { match: string }[] }[] }>;
      const result = await fn({});
      expect(result.candidates[0]?.candidates[0]?.match).toBe("resource_signature");
    });
  });

  it("offers a BELOW-THRESHOLD group that exactly duplicates an existing module", () => {
    // one inline bucket, one single-resource house module: too small to cluster,
    // but exactly the "inline resource duplicating an existing local module"
    // convergence case — offered with the module's real leaf name.
    const cwd = makeDir({
      "main.tf": `resource "aws_s3_bucket" "data" { bucket = "d" }`,
      "modules/bucket/main.tf": `variable "bucket_name" { type = string }
resource "aws_s3_bucket" "this" { bucket = var.bucket_name }`,
    });

    const found = findExtractionCandidates(cwd, undefined);

    expect(found).toHaveLength(1);
    expect(found[0]?.cluster.resources).toEqual([res("aws_s3_bucket", "data")]);
    expect(found[0]?.candidates[0]).toMatchObject({
      match: "resource_signature",
      source: "./modules/bucket",
    });
    expect(found[0]?.candidates[0]?.expected_moves).toEqual([
      { from: "aws_s3_bucket.data", to: "module.data.aws_s3_bucket.this" },
    ]);
  });

  it("does NOT offer a small group a module with a broader signature — exact means exact", () => {
    // the three-resource house module is not a duplicate of a lone bucket:
    // adopting it would CREATE versioning + public-access-block, which the
    // equivalence proof would only catch after the work was done. At 1–2
    // resources, anything but an exact signature is noise.
    const cwd = makeDir({
      "main.tf": `resource "aws_s3_bucket" "data" { bucket = "d" }`,
      "modules/bucket/main.tf": HOUSE_MODULE_TF,
    });
    expect(findExtractionCandidates(cwd, undefined)).toEqual([]);
  });

  it("small-group exactness also declines a module declaring the type twice", () => {
    const cwd = makeDir({
      "main.tf": `resource "aws_s3_bucket" "data" { bucket = "d" }`,
      "modules/pair/main.tf": `resource "aws_s3_bucket" "primary" {}
resource "aws_s3_bucket" "replica" {}`,
    });
    // same type set, but the address mapping is a guess — never offered.
    expect(findExtractionCandidates(cwd, undefined)).toEqual([]);
  });
});

describe("ModuleExtractionCandidatesTool", () => {
  it("returns the ok envelope with clusters and the verify note", async () => {
    const cwd = makeDir({
      "main.tf": ROOT_TF,
      "modules/bucket/main.tf": HOUSE_MODULE_TF,
    });
    const ctx = {
      payload: { cwd },
      toolState: {},
      tmpdir: makeDir(),
    } as unknown as LocalToolContext;
    const fn = ModuleExtractionCandidatesTool(ctx).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    const result = await fn({});

    expect(result).toMatchObject({
      ok: true,
      cluster_count: 1,
      matched_count: 1,
    });
    expect(String(result.note)).toContain("refactor_safe");
    // the reasons are recorded for create_pull_request, which appends the
    // adopted candidate's reason to a refactor PR body the agent left bare.
    const reasons = ctx.toolState.scanSession?.extractionSelectionReasons ?? {};
    expect(reasons["./modules/bucket"]).toContain("declares");
  });

  it("degrades green on a workspace with nothing to extract", async () => {
    const cwd = makeDir({ "main.tf": `resource "aws_instance" "web" {}` });
    const ctx = {
      payload: { cwd },
      toolState: {},
      tmpdir: makeDir(),
    } as unknown as LocalToolContext;
    const fn = ModuleExtractionCandidatesTool(ctx).execute as (
      p: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    const result = await fn({});

    expect(result).toMatchObject({
      ok: true,
      cluster_count: 0,
      matched_count: 0,
    });
  });

  it("marks report_only per cluster: a module repo's own code, not a deployment root in it", async () => {
    const provider = `provider "aws" {\n  region = "eu-west-1"\n}\n`;
    const cwd = makeDir({
      "main.tf": ROOT_TF,
      "modules/bucket/main.tf": HOUSE_MODULE_TF,
      "envs/prod/main.tf": provider + ROOT_TF,
      "examples/complete/main.tf": provider + ROOT_TF,
    });
    const ctx = {
      payload: { cwd },
      toolState: {},
      tmpdir: makeDir(),
    } as unknown as LocalToolContext;
    const fn = ModuleExtractionCandidatesTool(ctx).execute as (
      p: Record<string, unknown>,
    ) => Promise<{
      report_only?: true;
      candidates: { cluster: { file: string }; report_only?: true }[];
    }>;

    const result = await fn({});

    expect(result.report_only).toBeUndefined();
    const byFile = Object.fromEntries(
      result.candidates.map((c) => [c.cluster.file, c.report_only]),
    );
    expect(byFile).toEqual({ "main.tf": true, "envs/prod/main.tf": undefined });
  });
});

describe("parseResourceBlocks over comments", () => {
  const HIDDEN_HCL = [
    '/* c */ resource "aws_db_instance" "inline" {',
    '  identifier = "inline"',
    "}",
    "/*",
    'resource "aws_db_instance" "commented" {',
    '  identifier = "commented"',
    "}",
    "*/",
    '# resource "aws_s3_bucket" "hashed" {}',
    'resource "aws_s3_bucket" "real" { # { a stray brace in a comment',
    '  bucket = "real"',
    "}",
  ].join("\n");

  it("reads a header after an inline comment and not one commented out", () => {
    expect(parseResourceBlocks(HIDDEN_HCL).map((r) => `${r.type}.${r.name}`)).toEqual([
      "aws_db_instance.inline",
      "aws_s3_bucket.real",
    ]);
  });
});
