import { describe, expect, it } from "vitest";
import { scanCloudNames } from "#app/mcp/terraform/cloudNames";
import { type NamingPolicy, parseNamingPolicy } from "#app/mcp/terraform/namingPolicy";
import { type PlanFile, parseTerraformPlanFile } from "#app/mcp/terraform/plan";
import { scanPlanCloudNames } from "#app/mcp/terraform/planCloudNames";
import { REDACTED } from "#app/mcp/terraform/planRedact";

/** the findings of a plan scan, for the tests that do not look at its gaps */
const scanConcerns = (...args: Parameters<typeof scanPlanCloudNames>) =>
  scanPlanCloudNames(...args).concerns;

const policy = (block: Record<string, unknown>): NamingPolicy =>
  parseNamingPolicy(JSON.stringify(block)).policy!;

interface Change {
  address: string;
  type: string;
  name: string;
  actions?: string[];
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  unknown?: Record<string, unknown>;
  sensitive?: Record<string, unknown>;
  mode?: string;
}

/** a `terraform show -json` document, parsed the way the scan reads a supplied plan. */
function plan(...changes: Change[]): PlanFile {
  return parseTerraformPlanFile(
    JSON.stringify({
      format_version: "1.2",
      terraform_version: "1.14.0",
      resource_changes: changes.map((c) => ({
        address: c.address,
        mode: c.mode ?? "managed",
        type: c.type,
        name: c.name,
        change: {
          actions: c.actions ?? ["create"],
          before: c.before === undefined ? null : c.before,
          after: c.after === undefined ? {} : c.after,
          after_unknown: c.unknown ?? {},
          after_sensitive: c.sensitive ?? {},
        },
      })),
    }),
  );
}

const STORAGE = `resource "azurerm_storage_account" "logs" {
  location = "uksouth"
  name     = "st\${var.env}"
}
`;
const files = (hcl: string, path = "main.tf") => [{ path, hcl }];
const summary = (hcl: string, p: PlanFile | null, pol: NamingPolicy | null = policy({})) =>
  scanConcerns(files(hcl), pol, p).map((c) => [c.rule_id, c.location.file, c.location.line]);

const badStorage = (extra: Partial<Change> = {}): Change => ({
  address: "azurerm_storage_account.logs",
  type: "azurerm_storage_account",
  name: "logs",
  after: { name: "st-Prod", location: "uksouth" },
  ...extra,
});

describe("scanPlanCloudNames", () => {
  it("reports a created resource whose name a variable builds and Azure would refuse, at the name argument", () => {
    const [c, ...rest] = scanConcerns(files(STORAGE), policy({}), plan(badStorage()));
    expect(rest).toEqual([]);
    expect([c?.rule_id, c?.location.file, c?.location.line, c?.severity, c?.category]).toEqual([
      "arkwarden:name-invalid",
      "main.tf",
      3,
      "medium",
      "correctness",
    ]);
    // names the instance and says where the value comes from
    expect(c?.evidence).toContain("`azurerm_storage_account.logs`");
    expect(c?.evidence).toContain("supplied plan");
    expect(c?.evidence).toContain('"st-Prod"');
    expect(c?.remediation_hint).toContain("supplied plan");
  });

  it("reads a replacement as a create, in either action order", () => {
    for (const actions of [
      ["delete", "create"],
      ["create", "delete"],
    ]) {
      expect(summary(STORAGE, plan(badStorage({ actions })))).toEqual([
        ["arkwarden:name-invalid", "main.tf", 3],
      ]);
    }
  });

  it("does not report an update, a delete, a no-op or a data source", () => {
    for (const change of [
      badStorage({ actions: ["update"] }),
      badStorage({ actions: ["delete"] }),
      badStorage({ actions: ["no-op"] }),
      badStorage({ mode: "data" }),
      badStorage({ after: null }),
    ]) {
      expect(summary(STORAGE, plan(change))).toEqual([]);
    }
  });

  it("skips a value the plan marks unknown, or hides behind a redaction marker", () => {
    expect(
      summary(STORAGE, plan(badStorage({ after: { name: "st-Prod" }, unknown: { name: true } }))),
    ).toEqual([]);
    expect(summary(STORAGE, plan(badStorage({ after: { name: REDACTED } })))).toEqual([]);
    expect(summary(STORAGE, plan(badStorage({ after: { location: "uksouth" } })))).toEqual([]);
  });

  it("reports nothing without a plan or without a naming block", () => {
    expect(summary(STORAGE, null)).toEqual([]);
    expect(summary(STORAGE, plan(badStorage()), null)).toEqual([]);
  });

  it("skips a name that is valid, and a type the data does not cover", () => {
    expect(summary(STORAGE, plan(badStorage({ after: { name: "stprod" } })))).toEqual([]);
    expect(
      summary(
        `resource "kubernetes_namespace" "logs" { metadata { name = "x\${var.a}" } }`,
        plan({
          address: "kubernetes_namespace.logs",
          type: "kubernetes_namespace",
          name: "logs",
          after: { name: "Not_Valid" },
        }),
      ),
    ).toEqual([]);
  });

  it("maps a module instance to the block in the module, through the call and its key", () => {
    const tree = [
      {
        path: "main.tf",
        hcl: `module "net" {
  source   = "./modules/net"
  for_each = toset(["a"])
}
`,
      },
      {
        path: "modules/net/main.tf",
        hcl: `variable "n" {}

resource "azurerm_storage_account" "sa" {
  name = "st\${var.n}"
}
`,
      },
    ];
    const found = scanConcerns(
      tree,
      policy({}),
      plan({
        address: 'module.net["a"].azurerm_storage_account.sa',
        type: "azurerm_storage_account",
        name: "sa",
        after: { name: "st-a" },
      }),
    );
    expect(found.map((c) => [c.location.file, c.location.line])).toEqual([
      ["modules/net/main.tf", 4],
    ]);
    expect(found[0]?.evidence).toContain('module.net["a"].azurerm_storage_account.sa');
  });

  it("skips an address it cannot map to exactly one block, rather than guess a file", () => {
    const change = badStorage({ address: "module.gone.azurerm_storage_account.logs" });
    expect(summary(STORAGE, plan(change))).toEqual([]);
    // the same address declared in two root-level places is ambiguous
    const two = [
      { path: "a/main.tf", hcl: STORAGE },
      { path: "b/main.tf", hcl: STORAGE },
    ];
    expect(scanConcerns(two, policy({}), plan(badStorage()))).toEqual([]);
    // the same address in the root and in another directory: the plan is of one of them, and it
    // is the root's only where it agrees with the root's literal arguments
    const rival = [
      { path: "main.tf", hcl: STORAGE },
      { path: "envs/b/main.tf", hcl: STORAGE.replace("uksouth", "westeurope") },
    ];
    expect(scanConcerns(rival, policy({}), plan(badStorage())).map((c) => c.location.file)).toEqual(
      ["main.tf"],
    );
    expect(
      scanConcerns(
        rival,
        policy({}),
        plan(badStorage({ after: { name: "st-Prod", location: "westeurope" } })),
      ),
    ).toEqual([]);
  });

  it("says what it could not place, so a re-scan never reads a missing finding as a fix", () => {
    const gaps = (hcl: string, change: Change) =>
      scanPlanCloudNames(files(hcl), policy({}), plan(change)).gaps.map((g) => [g.check, g.reason]);
    // a renamed label: the plan still shows the bad name, but no block is named `logs`
    const [[check, reason]] = gaps(STORAGE.replace('"logs"', '"audit"'), badStorage()) as [
      [string, string],
    ];
    expect(check).toBe("plan-names-unplaced");
    expect(reason).toContain("`azurerm_storage_account.logs`");
    expect(reason).toContain("could not be placed");
    // placed, or not a name that breaks a rule: nothing to say
    expect(gaps(STORAGE, badStorage())).toEqual([]);
    expect(
      gaps(STORAGE.replace('"logs"', '"audit"'), badStorage({ after: { name: "stprod" } })),
    ).toEqual([]);
    // and a hostile address is a code span in the gap
    const hostile = badStorage({ address: "azurerm_storage_account.x`@octocat" });
    expect(gaps(STORAGE, hostile)[0]?.[1]).toContain("`azurerm_storage_account.x @octocat`");
  });

  it("leaves a literal name to the source scan, so no name is reported twice", () => {
    const hcl = `resource "azurerm_storage_account" "logs" {
  location = "uksouth"
  name     = "st-Prod"
}
`;
    const p = plan(badStorage());
    expect(scanConcerns(files(hcl), policy({}), p)).toEqual([]);
    expect(scanCloudNames(files(hcl), policy({}))).toHaveLength(1);
  });

  it("reports one finding for the name argument of a for_each, counting the other instances", () => {
    const hcl = `resource "azurerm_storage_account" "logs" {
  for_each = toset(["a", "b", "c"])
  location = "uksouth"
  name     = "st\${each.key}"
}
`;
    const change = (key: string): Change => ({
      address: `azurerm_storage_account.logs["${key}"]`,
      type: "azurerm_storage_account",
      name: "logs",
      after: { name: `st-${key}`, location: "uksouth" },
    });
    const found = scanConcerns(files(hcl), policy({}), plan(change("a"), change("b"), change("c")));
    expect(found).toHaveLength(1);
    expect(found[0]?.location.line).toBe(4);
    expect(found[0]?.evidence).toContain('azurerm_storage_account.logs["a"]');
    expect(found[0]?.evidence).toContain("2 other instances");
    expect(found[0]?.evidence).toContain(
      '`azurerm_storage_account.logs["b"]`, `azurerm_storage_account.logs["c"]`',
    );
  });

  it("applies the convention to the planned name, with the plan's own arguments", () => {
    const hcl = `resource "azurerm_key_vault" "v" {
  name = "\${var.app}-\${var.env}"
}
`;
    const change: Change = {
      address: "azurerm_key_vault.v",
      type: "azurerm_key_vault",
      name: "v",
      after: { name: "secrets-prod" },
    };
    const [c, ...rest] = scanConcerns(files(hcl), policy({ preset: "azure-caf" }), plan(change));
    expect(rest).toEqual([]);
    expect([c?.rule_id, c?.severity, c?.location.line]).toEqual([
      "arkwarden:name-off-convention",
      "low",
      2,
    ]);
    expect(c?.evidence).toContain("`kv`");
    expect(c?.evidence).toContain("supplied plan");
    // a name that follows the convention is quiet
    expect(
      scanConcerns(
        files(hcl),
        policy({ preset: "azure-caf" }),
        plan({ ...change, after: { name: "kv-app-prod" } }),
      ),
    ).toEqual([]);
    // and the convention check stays off without a preset or pattern
    expect(scanConcerns(files(hcl), policy({}), plan(change))).toEqual([]);
  });

  it("reports both rules, separately, for a name that breaks both", () => {
    const hcl = `resource "azurerm_key_vault" "v" {
  name = "\${var.app}"
}
`;
    const found = scanConcerns(
      files(hcl),
      policy({ preset: "azure-caf" }),
      plan({
        address: "azurerm_key_vault.v",
        type: "azurerm_key_vault",
        name: "v",
        after: { name: "x".repeat(30) },
      }),
    );
    expect(found.map((c) => c.rule_id).sort()).toEqual([
      "arkwarden:name-invalid",
      "arkwarden:name-off-convention",
    ]);
  });

  it("skips an exempt address", () => {
    const p = plan(badStorage());
    expect(summary(STORAGE, p, policy({ exempt: ["azurerm_storage_account.logs"] }))).toEqual([]);
    expect(summary(STORAGE, p, policy({ exempt: ["azurerm_storage_account.*"] }))).toEqual([]);
  });

  it("quotes a hostile name and address as data", () => {
    const hostile = `x\`\n# heading ${"y".repeat(500)}`;
    const [c] = scanConcerns(
      files(STORAGE),
      policy({}),
      plan(badStorage({ after: { name: hostile, location: "uksouth" } })),
    );
    expect(c?.evidence).not.toContain("\n");
    expect(c?.evidence.length).toBeLessThan(1500);
  });
  it("does not quote a name the plan marks sensitive", () => {
    const sensitive = badStorage({ after: { name: "st-Prod" }, sensitive: { name: true } });
    expect(summary(STORAGE, plan(sensitive))).toEqual([]);
    // an unredacted plan holds the value; a sensitive marker on another attribute is not this one's
    const other = badStorage({ after: { name: "st-Prod" }, sensitive: { admin_password: true } });
    expect(summary(STORAGE, plan(other))).toEqual([["arkwarden:name-invalid", "main.tf", 3]]);
  });
  // a wall-clock ceiling: a loaded runner can miss it once, a quadratic regression misses it every time
  it("is linear in the number of instances of one name argument", { retry: 2 }, () => {
    const hcl = `resource "azurerm_storage_account" "logs" {
  count    = 40000
  location = "uksouth"
  name     = "st\${count.index}"
}
`;
    const changes = Array.from(
      { length: 40_000 },
      (_, i): Change => ({
        address: `azurerm_storage_account.logs[${i}]`,
        type: "azurerm_storage_account",
        name: "logs",
        after: { name: `st-${i}`, location: "uksouth" },
      }),
    );
    const p = plan(...changes);
    const started = Date.now();
    const found = scanConcerns(files(hcl), policy({}), p);
    // quadratic work took 7 s here; linear takes well under one
    expect(Date.now() - started).toBeLessThan(2000);
    expect(found).toHaveLength(1);
    expect(found[0]?.evidence).toContain("39999 other instances");
    expect(found[0]?.evidence).toContain("and 39996 more");
  });
  it("does not judge a replacement whose existing resource already holds the same name", () => {
    const legacy = { name: "st-Prod", location: "uksouth" };
    // the resource exists under that name, so a replacement is not caused by it
    expect(
      summary(STORAGE, plan(badStorage({ actions: ["delete", "create"], before: legacy }))),
    ).toEqual([]);
    // a replacement that gives the resource a NEW bad name is judged
    expect(
      summary(
        STORAGE,
        plan(badStorage({ actions: ["delete", "create"], before: { ...legacy, name: "stprod" } })),
      ),
    ).toEqual([["arkwarden:name-invalid", "main.tf", 3]]);
  });

  it("says a rename replaces nothing only because the plan creates the resource", () => {
    const [c] = scanConcerns(files(STORAGE), policy({}), plan(badStorage()));
    expect(c?.remediation_hint).toContain("the plan creates it");
    expect(c?.remediation_hint).not.toContain("already exists");
  });
  it("keeps a finding when the block's other literal arguments were edited after the plan was made", () => {
    // the plan says account_tier = Standard, the source now says Premium: the name argument is
    // still built from a variable and the plan still shows the bad name, so the finding stands
    const edited = `resource "azurerm_storage_account" "logs" {
  location     = "uksouth"
  account_tier = "Premium"
  name         = "st\${var.env}"
}
`;
    const stale = plan(
      badStorage({ after: { name: "st-Prod", location: "uksouth", account_tier: "Standard" } }),
    );
    expect(summary(edited, stale)).toEqual([["arkwarden:name-invalid", "main.tf", 4]]);
    // a fix that writes the name as a literal that passes moves it to the source scan: gone
    expect(summary(edited.replace(/name\s+=.*/, 'name = "stprod"'), stale)).toEqual([]);
  });
});
