import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadProvidersSchema:
    vi.fn<
      (
        cwd: string,
      ) => Map<
        string,
        { attributes: Set<string>; blocks: Set<string>; deprecated: Set<string> }
      > | null
    >(),
}));

// The persisted-secret rule is defined by what the INSTALLED provider declares,
// so the schema is the one input worth controlling directly. Mocking it keeps
// these tests off a real `terraform providers schema` subprocess without weakening
// what they assert.
vi.mock("#app/mcp/providerSchema", () => ({
  loadProvidersSchema: mocks.loadProvidersSchema,
}));

// The real reader, which one test overrides to stand in for a var-file walk the
// default 50 MiB budget cut short.
const tree = vi.hoisted(() => ({ readTfvarsJsonTree: vi.fn() }));
vi.mock("#app/mcp/terraform/tree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/tree")>();
  tree.readTfvarsJsonTree.mockImplementation(actual.readTfvarsJsonTree);
  return { ...actual, readTfvarsJsonTree: tree.readTfvarsJsonTree };
});

const { scanNative } = await import("#app/mcp/terraform/nativeScan");
const { buildVerificationSummary } = await import("#app/mcp/terraform/verification");
const { NATIVE_SOURCE, NATIVE_RULES } = await import("#app/mcp/terraform/nativeRules");
const { parseNamingPolicy } = await import("#app/mcp/terraform/namingPolicy");
const { parseTerraformPlanFile } = await import("#app/mcp/terraform/plan");
const { unverifiableSources } = await import("#app/mcp/terraform/scanCoverage");

/**
 * The lock file a well-formed root carries. Without one these trees trip the supply-chain rules
 * (`missing-provider-lock-file`, `provider-version-range`), correctly — the fixture is completed
 * rather than the assertions loosened, for the reason `WELL_FORMED_ROOT` gives below.
 */
const LOCK_FILE = `provider "registry.terraform.io/hashicorp/aws" {
  version     = "5.31.0"
  constraints = "~> 5.0"
  hashes = [
    "h1:aaa=",
    "zh:111",
    "zh:222",
  ]
}
`;

function makeDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-native-"));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  // every fixture is a root with one provider; give it the lock file unless the test wrote its own
  if (!(".terraform.lock.hcl" in files)) writeFileSync(join(dir, ".terraform.lock.hcl"), LOCK_FILE);
  return dir;
}

const RDS_SCHEMA = new Map([
  [
    "aws_db_instance",
    {
      attributes: new Set(["password", "password_wo", "password_wo_version", "engine"]),
      blocks: new Set<string>(),
      deprecated: new Set<string>(),
    },
  ],
]);

/** a post-split AWS provider: the v4 arguments still exist and are flagged. */
const S3_SCHEMA = new Map([
  [
    "aws_s3_bucket",
    {
      attributes: new Set(["bucket", "acl", "tags"]),
      blocks: new Set(["versioning"]),
      deprecated: new Set(["acl", "versioning"]),
    },
  ],
]);

const LEGACY_S3_TF = `resource "aws_s3_bucket" "data" {\n  bucket = "b"\n  acl    = "private"\n\n  versioning {\n    enabled = true\n  }\n}\n`;

/**
 * A well-formed root's version requirements, added to every fixture dir below.
 *
 * Without it these minimal trees trip `missing-required-version` /
 * `missing-required-providers` — correctly, since a dir with resources and no
 * constraints anywhere IS that finding. Each test here asserts the EXACT
 * concern set for the rule it is about, so the fixture is completed rather
 * than the assertion loosened: a filtered assertion would stop catching an
 * accidental extra finding, which is most of what these tests are for.
 */
const WELL_FORMED_ROOT = `terraform {
  required_version = "~> 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}
`;

const DB_TF = `resource "aws_db_instance" "main" {\n  engine   = "postgres"\n  password = var.db_password\n}\n`;
const TRIGGER_TF = `resource "aws_instance" "web" {\n  lifecycle {\n    action_trigger {\n      events  = [after_create]\n      actions = [action.a.b]\n    }\n  }\n}\n`;

beforeEach(() => {
  mocks.loadProvidersSchema.mockReset();
});

describe("scanNative", () => {
  it("produces both rule families as one `arkwarden` outcome", () => {
    mocks.loadProvidersSchema.mockReturnValue(RDS_SCHEMA);
    const outcome = scanNative(
      makeDir({ "versions.tf": WELL_FORMED_ROOT, "db.tf": DB_TF, "web.tf": TRIGGER_TF }),
    );
    expect(outcome.source).toBe(NATIVE_SOURCE);
    expect(outcome.ran).toBe(true);
    expect(outcome.concerns.map((c: { rule_id: string }) => c.rule_id).sort()).toEqual([
      "arkwarden:imperative-action-trigger",
      "arkwarden:secret-persisted-to-state",
    ]);
    // the state-file rule reports its own gap here: a temp dir is not a git
    // repository, so whether state is committed could not be established
    expect(
      outcome.partial?.filter(
        (g: { check: string }) => g.check !== "arkwarden:committed-state-file",
      ),
    ).toEqual([]);
  });

  it("still RUNS without a provider schema, but says which half went blind", () => {
    // This is the distinction that matters: `ran: true` with zero persisted-secret
    // findings would otherwise read as "checked and clean" when nothing was checked.
    mocks.loadProvidersSchema.mockReturnValue(null);
    const outcome = scanNative(
      makeDir({ "versions.tf": WELL_FORMED_ROOT, "db.tf": DB_TF, "web.tf": TRIGGER_TF }),
    );
    expect(outcome.ran).toBe(true);
    expect(outcome.concerns.map((c: { rule_id: string }) => c.rule_id)).toEqual([
      "arkwarden:imperative-action-trigger",
    ]);
    // Named for the shared PRECONDITION, not for one rule: both schema-backed
    // rules go blind together, and naming only one would have understated the
    // gap the moment the second landed.
    expect(outcome.partial?.map((g: { check: string }) => g.check)).toContain(
      "arkwarden:provider-schema",
    );
    expect(
      outcome.partial?.find((g: { check: string }) => g.check === "arkwarden:provider-schema")
        ?.reason,
    ).toMatch(/provider schema unavailable/);
  });

  it("reports the v4 `aws_s3_bucket` split from the same tree read", () => {
    mocks.loadProvidersSchema.mockReturnValue(S3_SCHEMA);
    const outcome = scanNative(makeDir({ "versions.tf": WELL_FORMED_ROOT, "s3.tf": LEGACY_S3_TF }));
    expect(outcome.concerns.map((c: { rule_id: string }) => c.rule_id)).toEqual([
      "arkwarden:deprecated-s3-bucket-argument",
      "arkwarden:deprecated-s3-bucket-argument",
    ]);
    // as above: the only gap a temp dir produces is the state-file rule's
    expect(
      outcome.partial?.filter(
        (g: { check: string }) => g.check !== "arkwarden:committed-state-file",
      ),
    ).toEqual([]);
  });

  it("goes blind on the S3 split too when there is no provider schema", () => {
    // The same tree, the same rule, no schema — and NOTHING reported, because
    // whether `acl` is deprecated is a fact about the pinned provider major. A
    // silent zero here would read as "checked and clean".
    mocks.loadProvidersSchema.mockReturnValue(null);
    const outcome = scanNative(makeDir({ "versions.tf": WELL_FORMED_ROOT, "s3.tf": LEGACY_S3_TF }));
    expect(outcome.concerns).toEqual([]);
    expect(outcome.partial?.map((g: { check: string }) => g.check)).toContain(
      "arkwarden:provider-schema",
    );
  });

  it("says nothing about a block that has already migrated", () => {
    // The rule declining to fire here is the whole of what we claim about
    // already-migrated resources. We deliberately do NOT go on to suppress other
    // scanners' stale findings on the same block: that would mean guessing at
    // their message text, and waving away a real finding is worse than leaving a
    // stale one visible.
    mocks.loadProvidersSchema.mockReturnValue(RDS_SCHEMA);
    const outcome = scanNative(
      makeDir({
        "versions.tf": WELL_FORMED_ROOT,
        "db.tf": `resource "aws_db_instance" "main" {\n  password_wo         = var.p\n  password_wo_version = 1\n}\n`,
      }),
    );
    expect(outcome.concerns).toEqual([]);
  });

  it("reads `.tfvars` inputs for hardcoded secrets, though no other rule sees them", () => {
    mocks.loadProvidersSchema.mockReturnValue(RDS_SCHEMA);
    const outcome = scanNative(
      makeDir({
        "versions.tf": WELL_FORMED_ROOT,
        "terraform.tfvars": `region = "eu-west-1"\n`,
        "prod.auto.tfvars": `db_password = "hunter2-prod"\n`,
      }),
    );
    expect(
      outcome.concerns.map(
        (c: { rule_id: string; location: { file: string } }) => `${c.rule_id} ${c.location.file}`,
      ),
    ).toEqual(["arkwarden:hardcoded-secret-argument prod.auto.tfvars"]);
  });

  it("reads `.tfvars.json` inputs too, as JSON pairs", () => {
    mocks.loadProvidersSchema.mockReturnValue(RDS_SCHEMA);
    const outcome = scanNative(
      makeDir({
        "versions.tf": WELL_FORMED_ROOT,
        "prod.auto.tfvars.json": `{\n  "region": "eu-west-1",\n  "db": { "db_password": "hunter2-prod" }\n}\n`,
      }),
    );
    expect(
      outcome.concerns.map(
        (c: { rule_id: string; location: { file: string; line: number | null } }) =>
          `${c.rule_id} ${c.location.file}:${c.location.line}`,
      ),
    ).toEqual(["arkwarden:hardcoded-secret-argument prod.auto.tfvars.json:3"]);
  });

  it("is deterministic — the same tree yields the same concern ids (the ✗→✓ contract)", () => {
    mocks.loadProvidersSchema.mockReturnValue(RDS_SCHEMA);
    const dir = makeDir({ "versions.tf": WELL_FORMED_ROOT, "db.tf": DB_TF });
    const ids = () => scanNative(dir).concerns.map((c: { id: string }) => c.id);
    expect(ids()).toEqual(ids());
  });
});

describe("buildVerificationSummary with a partial scanner", () => {
  it("lists a partially-blind scanner's gap alongside the ones that never ran", () => {
    const summary = buildVerificationSummary(
      [],
      [
        {
          source: NATIVE_SOURCE,
          ran: true,
          concerns: [],
          partial: [{ check: "x", reason: "why" }],
        },
        {
          source: "trivy",
          ran: false,
          skipped_reason: "not installed",
          concerns: [],
        },
      ],
    );
    // "verified" has to stay a truthful word: the native pack ran, but one of its
    // checks did not, and that gap is reported rather than absorbed.
    expect(summary.coverage.verified).toEqual([NATIVE_SOURCE]);
    expect(summary.coverage.inconclusive).toEqual([
      { source: "x", reason: "why" },
      { source: "trivy", reason: "not installed" },
    ]);
    expect(summary.counts.inconclusive).toBe(2);
  });
});

/**
 * A truncated walk blinds EVERY rule at once — no rule can report on a file it
 * was never handed — so it is the pack's coverage gap rather than any one
 * scanner's, and it has to travel out through the same `partial` channel the
 * verification summary already reads as INCONCLUSIVE.
 */
describe("workspace truncation", () => {
  it("reports no gap when the tree was read whole", () => {
    const outcome = scanNative(makeDir({ "versions.tf": WELL_FORMED_ROOT, "db.tf": DB_TF }), {
      tree: { files: [{ path: "db.tf", hcl: DB_TF }], truncated: null, oversize: [] },
    });
    expect(outcome.partial?.some((g) => g.check.endsWith("workspace-truncated")) ?? false).toBe(
      false,
    );
  });

  it("reports the gap when the walk was cut short", () => {
    const outcome = scanNative(makeDir({ "versions.tf": WELL_FORMED_ROOT, "db.tf": DB_TF }), {
      tree: {
        files: [{ path: "db.tf", hcl: DB_TF }],
        truncated: { reason: "file-cap", cap: 2000, maxDepth: 8 },
        oversize: [],
      },
    });
    const gap = outcome.partial?.find((g) => g.check.endsWith("workspace-truncated"));
    expect(gap).toBeDefined();
    expect(gap?.reason).toContain("2000-file limit");
    // still `ran: true` — the pack DID run; what it could not do is see everything.
    expect(outcome.ran).toBe(true);
  });

  it("reports the schema gap and the truncation gap side by side", () => {
    mocks.loadProvidersSchema.mockReturnValue(null);
    const outcome = scanNative(makeDir({ "versions.tf": WELL_FORMED_ROOT, "db.tf": DB_TF }), {
      tree: {
        files: [{ path: "db.tf", hcl: DB_TF }],
        truncated: { reason: "file-cap", cap: 2000, maxDepth: 8 },
        oversize: [],
      },
    });
    // the reason `partial` is a list: these causes are independent and a reader
    // told only about one would draw the wrong conclusion about the other.
    // (The state-file rule adds a third here for the same reason — a temp dir
    // is not a git repository — and is filtered out to keep this assertion
    // about the two the test is named for.)
    expect(
      outcome.partial
        ?.map((g) => g.check)
        .filter((c) => c !== "arkwarden:committed-state-file")
        .sort(),
    ).toEqual(["arkwarden:provider-schema", "arkwarden:workspace-truncated"]);
  });

  it("reports the schema gap once, not once per blind rule", () => {
    mocks.loadProvidersSchema.mockReturnValue(null);
    const outcome = scanNative(makeDir({ "versions.tf": WELL_FORMED_ROOT, "s3.tf": LEGACY_S3_TF }));
    const schemaGaps = outcome.partial?.filter((g) => g.check === "arkwarden:provider-schema");
    expect(schemaGaps).toHaveLength(1);
  });
});

describe("what the pack actually emits", () => {
  // The registry test next door compares the two DECLARED lists — what
  // `NATIVE_RULES` names against what each scanner says it owns. That leaves
  // one step unchecked: a scanner is free to emit an id it never declared, and
  // such a finding reaches the report with no band, no category and no
  // compliance mapping, which is precisely the ungoverned verdict the pack
  // exists to prevent. This is the only assertion that watches what actually
  // comes out.
  it("emits no rule id that the registry does not declare", () => {
    mocks.loadProvidersSchema.mockReturnValue(S3_SCHEMA);
    const outcome = scanNative(
      makeDir({
        "versions.tf": WELL_FORMED_ROOT,
        "s3.tf": LEGACY_S3_TF,
        "db.tf": DB_TF,
        // a second root with nothing declared, to wake the version and
        // interface families as well as the deprecation ones.
        "bare.tf": `provider "aws" {}\nvariable "untyped" {}\noutput "undocumented" { value = 1 }\n`,
      }),
    );
    // `NATIVE_RULES` ids are bare; a concern's `rule_id` carries the source
    // namespace. Comparing the two raw would pass by accident on an empty
    // intersection, so the namespace is applied here rather than stripped there.
    const declared = new Set(NATIVE_RULES.map((r: { id: string }) => `${NATIVE_SOURCE}:${r.id}`));
    const emitted = [...new Set(outcome.concerns.map((c: { rule_id: string }) => c.rule_id))];
    // a vacuous pass is the failure mode here: assert the scan actually fired.
    expect(emitted.length).toBeGreaterThan(0);
    expect(emitted.filter((id) => !declared.has(id))).toEqual([]);
  });
});

/**
 * A file too large to hold is a hole in the analysis. The pack must say so — an
 * unread file whose absence from the findings reads as a clean bill of health is
 * exactly the outcome the coverage-gap machinery exists to prevent.
 */
describe("oversize files", () => {
  it("reports a gap naming the files that were not scanned", () => {
    const outcome = scanNative(makeDir({ "db.tf": DB_TF }), {
      tree: {
        files: [{ path: "db.tf", hcl: DB_TF }],
        truncated: null,
        oversize: ["generated/huge.tf"],
      },
    });
    const gap = outcome.partial?.find((g) => g.check.endsWith("file-too-large"));
    expect(gap).toBeDefined();
    expect(gap?.reason).toContain("generated/huge.tf");
    expect(gap?.reason).toContain("not a pass");
    // the pack still RAN; what it could not do is see that one file.
    expect(outcome.ran).toBe(true);
  });

  it("reports a var-file it could not read, and a var-file walk cut short", () => {
    tree.readTfvarsJsonTree.mockReturnValueOnce({
      files: [],
      truncated: { reason: "byte-budget", budget: 50 * 1024 * 1024 },
      oversize: ["envs/huge.tfvars.json"],
    });
    const outcome = scanNative(makeDir({ "db.tf": DB_TF }), {
      tree: { files: [{ path: "db.tf", hcl: DB_TF }], truncated: null, oversize: [] },
    });
    const reasons = (outcome.partial ?? []).map((g) => g.reason).join("\n");
    expect(reasons).toContain("envs/huge.tfvars.json");
    expect(reasons).toContain("`.tfvars.json` files were never read");
  });

  it("reports no such gap when every file was read", () => {
    const outcome = scanNative(makeDir({ "db.tf": DB_TF }), {
      tree: { files: [{ path: "db.tf", hcl: DB_TF }], truncated: null, oversize: [] },
    });
    expect(outcome.partial?.some((g) => g.check.endsWith("file-too-large")) ?? false).toBe(false);
  });
});

describe("a supplied plan's names, through the native scan", () => {
  const STORAGE = (label: string) =>
    `resource "azurerm_storage_account" "${label}" {\n  location = "uksouth"\n  name     = "st\${var.env}"\n}\n`;
  const PLAN = parseTerraformPlanFile(
    JSON.stringify({
      format_version: "1.2",
      resource_changes: [
        {
          address: "azurerm_storage_account.logs",
          mode: "managed",
          type: "azurerm_storage_account",
          name: "logs",
          change: {
            actions: ["create"],
            before: null,
            after: { name: "st-Prod", location: "uksouth" },
            after_unknown: {},
          },
        },
      ],
    }),
  );
  const scan = (label: string) => {
    const hcl = STORAGE(label);
    return scanNative(makeDir({ "main.tf": hcl }), {
      tree: { files: [{ path: "main.tf", hcl }], truncated: null, oversize: [] },
      naming: parseNamingPolicy("{}").policy,
      plan: PLAN,
    });
  };

  it("reports the planned name, and leaves the source unable to call it fixed once its block is gone", () => {
    const before = scan("logs");
    expect(before.concerns.map((c) => c.rule_id)).toContain(`${NATIVE_SOURCE}:name-invalid`);
    expect(before.partial?.some((g) => g.check === "plan-names-unplaced") ?? false).toBe(false);

    // the label was renamed: the finding cannot be placed, and the re-scan says so
    const after = scan("audit");
    expect(after.concerns.map((c) => c.rule_id)).not.toContain(`${NATIVE_SOURCE}:name-invalid`);
    expect(after.partial?.map((g) => g.check)).toContain("plan-names-unplaced");
    expect(unverifiableSources([after]).get(NATIVE_SOURCE)).toContain("could not be placed");
  });
});
