/**
 * `terraform/plan.ts` — plan JSON parsing, destructiveness, blast radius, move
 * detection, stability comparison and multi-root aggregation. Migrated verbatim
 * from the `mcp/terraform.test.ts` monolith (E12).
 */

import { describe, expect, it } from "vitest";
import {
  aggregatePlans,
  classifyDestructive,
  comparePlanStability,
  computeBlastRadius,
  isNoOpPlan,
  isPureMovePlan,
  moduleAddressOf,
  movedAddresses,
  parseTerraformPlanFile,
  parseTerraformPlanJson,
  type RootPlan,
  resourceTypeOf,
  summaryFromPlanFile,
} from "#app/mcp/terraform/plan";

describe("aggregatePlans (multi-root plan aggregation)", () => {
  const ps = (over: Partial<ReturnType<typeof parseTerraformPlanJson>>) =>
    ({
      add: 0,
      change: 0,
      destroy: 0,
      changed: [],
      destructive: [],
      hasDestroyOrReplace: false,
      moved: [],
      ...over,
    }) as ReturnType<typeof parseTerraformPlanJson>;

  it("sums counts and unions changed/destructive across roots", () => {
    const roots: RootPlan[] = [
      {
        dir: "terraform",
        summary: ps({ add: 1, changed: [{ address: "aws_s3_bucket.a", action: "create" }] }),
        stable: true,
      },
      {
        dir: "terraform/core",
        summary: ps({
          destroy: 1,
          changed: [{ address: "aws_db_instance.db", action: "delete" }],
          destructive: [{ address: "aws_db_instance.db", action: "delete" }],
          hasDestroyOrReplace: true,
        }),
        stable: true,
      },
    ];
    const agg = aggregatePlans(roots);
    expect(agg).toMatchObject({ add: 1, destroy: 1, hasDestroyOrReplace: true });
    expect(agg.changed).toHaveLength(2);
    expect(agg.destructive).toEqual([{ address: "aws_db_instance.db", action: "delete" }]);
  });

  it("is non-idempotent if ANY root's plan was unstable", () => {
    expect(aggregatePlans([{ dir: "a", summary: ps({}), stable: true }]).idempotent).toBe(true);
    expect(
      aggregatePlans([
        { dir: "a", summary: ps({}), stable: true },
        { dir: "b", summary: ps({ change: 1 }), stable: false },
      ]).idempotent,
    ).toBe(false);
  });

  it("passes a single root straight through", () => {
    const agg = aggregatePlans([{ dir: ".", summary: ps({ add: 3, change: 2 }), stable: true }]);
    expect(agg).toMatchObject({ add: 3, change: 2, destroy: 0, idempotent: true });
  });
});

describe("resourceTypeOf", () => {
  it("extracts the type from a plain address", () => {
    expect(resourceTypeOf("aws_db_instance.main")).toBe("aws_db_instance");
  });

  it("strips module prefixes and index/key suffixes", () => {
    expect(resourceTypeOf("module.db.aws_db_instance.main")).toBe("aws_db_instance");
    expect(resourceTypeOf('aws_s3_bucket.data["prod"]')).toBe("aws_s3_bucket");
    expect(resourceTypeOf("module.a.module.b.google_storage_bucket.x[0]")).toBe(
      "google_storage_bucket",
    );
  });

  it("returns '' for an unparseable address", () => {
    expect(resourceTypeOf("nodots")).toBe("");
  });
});

describe("classifyDestructive (stateful vs ephemeral destroy/replace)", () => {
  it("counts secret values, stored objects and backups as stateful", () => {
    const types = [
      "aws_secretsmanager_secret_version",
      "aws_ssm_parameter",
      "azurerm_key_vault_secret",
      "azurerm_key_vault_certificate",
      "azurerm_postgresql_flexible_server_database",
      "google_secret_manager_secret_version",
      "google_storage_bucket_object",
      "aws_backup_vault",
    ];
    const out = classifyDestructive(types.map((t) => ({ address: `${t}.x`, action: "delete" })));
    expect(out.stateful.map((d) => d.type)).toEqual(types);
    expect(out.ephemeral).toEqual([]);
  });

  it("routes data-bearing types to stateful and recreatable types to ephemeral", () => {
    const out = classifyDestructive([
      { address: "aws_db_instance.main", action: "delete" },
      { address: "module.web.aws_instance.app", action: "replace" },
      { address: 'aws_s3_bucket.data["prod"]', action: "replace" },
    ]);
    expect(out.stateful.map((r) => r.address)).toEqual([
      "aws_db_instance.main",
      'aws_s3_bucket.data["prod"]',
    ]);
    expect(out.stateful[0]).toMatchObject({ type: "aws_db_instance", action: "delete" });
    expect(out.ephemeral.map((r) => r.address)).toEqual(["module.web.aws_instance.app"]);
  });

  it("returns empty partitions for an empty destructive set", () => {
    expect(classifyDestructive([])).toEqual({ stateful: [], ephemeral: [] });
  });
});

describe("classifyDestructive: data-bearing types the first list missed", () => {
  it.each([
    "aws_kms_key",
    "aws_secretsmanager_secret",
    "aws_msk_cluster",
    "aws_kinesis_stream",
    "azurerm_storage_container",
    "azurerm_key_vault",
    "azurerm_mssql_server",
    "azurerm_redis_cache",
    "azurerm_cosmosdb_mongo_database",
    "google_bigquery_table",
    "google_sql_database",
    "google_firestore_database",
    "google_spanner_instance",
    "google_pubsub_topic",
    "google_kms_crypto_key",
  ])("treats a destroyed %s as stateful", (type) => {
    const out = classifyDestructive([{ address: `${type}.x`, action: "delete" }]);
    expect(out.stateful.map((r) => r.type)).toEqual([type]);
  });
});

describe("parseTerraformPlanJson", () => {
  const lines = (...objs: unknown[]) => objs.map((o) => JSON.stringify(o)).join("\n");

  it("reads add/change/destroy from change_summary", () => {
    const out = lines(
      { "@level": "info", type: "version" },
      { type: "change_summary", changes: { add: 2, change: 1, remove: 0, operation: "plan" } },
    );
    const s = parseTerraformPlanJson(out);
    expect(s).toMatchObject({ add: 2, change: 1, destroy: 0, hasDestroyOrReplace: false });
    expect(s.destructive).toEqual([]);
  });

  it("collects deleted and replaced resources as destructive", () => {
    const out = lines(
      {
        type: "planned_change",
        change: { action: "create", resource: { addr: "aws_s3_bucket.a" } },
      },
      {
        type: "planned_change",
        change: { action: "delete", resource: { addr: "aws_db_instance.db" } },
      },
      {
        type: "planned_change",
        change: { action: "replace", resource: { addr: "aws_instance.web" } },
      },
      { type: "change_summary", changes: { add: 1, change: 0, remove: 2 } },
    );
    const s = parseTerraformPlanJson(out);
    expect(s.destroy).toBe(2);
    expect(s.hasDestroyOrReplace).toBe(true);
    expect(s.destructive).toEqual([
      { address: "aws_db_instance.db", action: "delete" },
      { address: "aws_instance.web", action: "replace" },
    ]);
  });

  it("treats *-then-delete forms as destructive", () => {
    const out = lines({
      type: "planned_change",
      change: { action: "create-then-delete", resource: { addr: "aws_instance.web" } },
    });
    expect(parseTerraformPlanJson(out).hasDestroyOrReplace).toBe(true);
  });

  it("ignores non-JSON / non-plan lines and tolerates empty output", () => {
    expect(parseTerraformPlanJson("not json\n\nProviders required...\n")).toEqual({
      add: 0,
      change: 0,
      destroy: 0,
      changed: [],
      destructive: [],
      hasDestroyOrReplace: false,
      moved: [],
    });
    expect(parseTerraformPlanJson("")).toMatchObject({ add: 0, hasDestroyOrReplace: false });
  });

  it("tracks `move` actions separately — never in `changed`", () => {
    const out = lines(
      {
        type: "planned_change",
        change: {
          action: "move",
          resource: { addr: "module.logging.aws_s3_bucket.this" },
          previous_resource: { addr: "aws_s3_bucket.logs" },
        },
      },
      { type: "change_summary", changes: { add: 0, change: 0, remove: 0 } },
    );
    const s = parseTerraformPlanJson(out);
    expect(s.changed).toEqual([]);
    expect(s.moved).toEqual([
      { address: "module.logging.aws_s3_bucket.this", previousAddress: "aws_s3_bucket.logs" },
    ]);
  });

  it("collects every real action into `changed`, ignoring no-op / read", () => {
    const out = lines(
      {
        type: "planned_change",
        change: { action: "create", resource: { addr: "aws_s3_bucket.a" } },
      },
      {
        type: "planned_change",
        change: { action: "update", resource: { addr: "aws_instance.web" } },
      },
      { type: "planned_change", change: { action: "no-op", resource: { addr: "aws_vpc.main" } } },
      {
        type: "planned_change",
        change: { action: "read", resource: { addr: "data.aws_ami.ubuntu" } },
      },
    );
    expect(parseTerraformPlanJson(out).changed).toEqual([
      { address: "aws_s3_bucket.a", action: "create" },
      { address: "aws_instance.web", action: "update" },
    ]);
  });

  it("ignores terraform's REAL no-op spelling `noop` (bug: was checking `no-op` only)", () => {
    // the machine-readable UI emits `"noop"` (no hyphen) for unchanged resources;
    // a `move` / `import` / `forget` is a state-only op that doesn't mutate live
    // infra. None should land in `changed` (they'd inflate the blast radius).
    const out = lines(
      { type: "planned_change", change: { action: "noop", resource: { addr: "aws_vpc.main" } } },
      { type: "planned_change", change: { action: "move", resource: { addr: "aws_s3_bucket.a" } } },
      {
        type: "planned_change",
        change: { action: "import", resource: { addr: "aws_s3_bucket.b" } },
      },
      {
        type: "planned_change",
        change: { action: "forget", resource: { addr: "aws_s3_bucket.c" } },
      },
      {
        type: "planned_change",
        change: { action: "update", resource: { addr: "aws_instance.web" } },
      },
    );
    expect(parseTerraformPlanJson(out).changed).toEqual([
      { address: "aws_instance.web", action: "update" },
    ]);
  });
});

describe("moduleAddressOf", () => {
  it("returns root for a top-level resource", () => {
    expect(moduleAddressOf("aws_s3_bucket.b")).toBe("root");
    expect(moduleAddressOf("aws_s3_bucket.b[0]")).toBe("root");
  });

  it("extracts the module call path, stripping the resource instance index", () => {
    expect(moduleAddressOf("module.db.aws_db_instance.main")).toBe("module.db");
    expect(moduleAddressOf("module.a.module.b.google_storage_bucket.x[0]")).toBe(
      "module.a.module.b",
    );
  });

  it("collapses count/for_each module instances to a single module address", () => {
    expect(moduleAddressOf("module.net[0].aws_vpc.main")).toBe("module.net");
    expect(moduleAddressOf("module.net[1].aws_vpc.main")).toBe("module.net");
    expect(moduleAddressOf('module.net["prod"].aws_vpc.main')).toBe("module.net");
  });
});

describe("computeBlastRadius", () => {
  const res = (...addrs: string[]) => addrs.map((address) => ({ address }));

  it("tiers by resource count: 0-2 low, 3-10 medium, >10 high", () => {
    expect(computeBlastRadius(res()).tier).toBe("low");
    expect(computeBlastRadius(res("aws_s3_bucket.a", "aws_s3_bucket.b")).tier).toBe("low");
    expect(computeBlastRadius(res("a.1", "a.2", "a.3")).tier).toBe("medium");
    const eleven = Array.from({ length: 11 }, (_, i) => ({ address: `aws_instance.n${i}` }));
    expect(computeBlastRadius(eleven).tier).toBe("high");
  });

  it("escalates to high when the change spans more than one module", () => {
    const out = computeBlastRadius(res("aws_s3_bucket.a", "module.net.aws_vpc.main"));
    expect(out.tier).toBe("high");
    expect(out.modules).toEqual(["module.net", "root"]);
    expect(out.resourceCount).toBe(2);
  });

  it("does NOT escalate when count/for_each instances of ONE module change", () => {
    const out = computeBlastRadius(res("module.net[0].aws_vpc.main", "module.net[1].aws_vpc.main"));
    expect(out.modules).toEqual(["module.net"]);
    expect(out.tier).toBe("low");
  });
});

describe("isPureMovePlan (modularization gate)", () => {
  const base = { add: 0, change: 0, destroy: 0, changed: [], moved: [] };

  it("is true only for ≥1 move and zero mutations", () => {
    expect(isPureMovePlan({ ...base, moved: [{ address: "module.x.aws_s3_bucket.this" }] })).toBe(
      true,
    );
  });

  it("is false without moves, or when anything mutates", () => {
    expect(isPureMovePlan(base)).toBe(false);
    expect(
      isPureMovePlan({
        ...base,
        moved: [{ address: "module.x.aws_s3_bucket.this" }],
        changed: [{ address: "aws_s3_bucket.other" }],
      }),
    ).toBe(false);
    expect(
      isPureMovePlan({ ...base, add: 1, moved: [{ address: "module.x.aws_s3_bucket.this" }] }),
    ).toBe(false);
  });
});

describe("comparePlanStability", () => {
  const plan = (over: Partial<ReturnType<typeof parseTerraformPlanJson>>) =>
    ({
      add: 0,
      change: 0,
      destroy: 0,
      changed: [],
      destructive: [],
      hasDestroyOrReplace: false,
      moved: [],
      ...over,
    }) as ReturnType<typeof parseTerraformPlanJson>;

  it("is stable when both plans have the same change set", () => {
    const a = plan({ change: 1, changed: [{ address: "aws_instance.web", action: "update" }] });
    const b = plan({ change: 1, changed: [{ address: "aws_instance.web", action: "update" }] });
    expect(comparePlanStability(a, b).stable).toBe(true);
  });

  it("is unstable when the counts or addresses differ (perpetual-diff smell)", () => {
    const a = plan({ change: 1, changed: [{ address: "aws_instance.web", action: "update" }] });
    const b = plan({ change: 2, changed: [{ address: "aws_instance.web", action: "update" }] });
    const out = comparePlanStability(a, b);
    expect(out.stable).toBe(false);
    expect(out.reason).toMatch(/not deterministic/);
  });

  it("ignores `changed` ordering", () => {
    const a = plan({
      add: 2,
      changed: [
        { address: "aws_s3_bucket.a", action: "create" },
        { address: "aws_s3_bucket.b", action: "create" },
      ],
    });
    const b = plan({
      add: 2,
      changed: [
        { address: "aws_s3_bucket.b", action: "create" },
        { address: "aws_s3_bucket.a", action: "create" },
      ],
    });
    expect(comparePlanStability(a, b).stable).toBe(true);
  });
});

describe("parseTerraformPlanJson (address + summary fallbacks)", () => {
  const lines = (...objs: unknown[]) => objs.map((o) => JSON.stringify(o)).join("\n");

  it("falls back to resource.resource, then '(unknown)', for the address", () => {
    const out = lines(
      {
        type: "planned_change",
        change: { action: "update", resource: { resource: "aws_instance.web" } },
      },
      { type: "planned_change", change: { action: "update", resource: {} } },
    );
    expect(parseTerraformPlanJson(out).changed).toEqual([
      { address: "aws_instance.web", action: "update" },
      { address: "(unknown)", action: "update" },
    ]);
  });

  it("coerces non-numeric change_summary counts to 0", () => {
    const out = lines({
      type: "change_summary",
      changes: { add: "nope", change: null, remove: undefined },
    });
    expect(parseTerraformPlanJson(out)).toMatchObject({ add: 0, change: 0, destroy: 0 });
  });

  it("skips a planned_change with no action", () => {
    const out = lines({
      type: "planned_change",
      change: { resource: { addr: "aws_s3_bucket.a" } },
    });
    expect(parseTerraformPlanJson(out).changed).toEqual([]);
  });
});

describe("aggregatePlans (empty input)", () => {
  it("returns a zeroed, idempotent aggregate for no roots", () => {
    expect(aggregatePlans([])).toEqual({
      add: 0,
      change: 0,
      destroy: 0,
      changed: [],
      destructive: [],
      hasDestroyOrReplace: false,
      idempotent: true,
      moved: [],
    });
  });
});

describe("parseTerraformPlanFile (plan file JSON)", () => {
  const doc = JSON.stringify({
    format_version: "1.2",
    terraform_version: "1.9.8",
    resource_changes: [
      {
        address: "module.data.aws_s3_bucket.this",
        previous_address: "aws_s3_bucket.data",
        mode: "managed",
        type: "aws_s3_bucket",
        name: "this",
        change: {
          actions: ["no-op"],
          before: { bucket: "b", id: "b" },
          after: { bucket: "b", id: "b" },
          after_unknown: {},
        },
      },
      {
        address: "data.aws_caller_identity.current",
        mode: "data",
        type: "aws_caller_identity",
        name: "current",
        change: { actions: ["read"], before: null, after: null, after_unknown: {} },
      },
    ],
  });

  it("reads addresses, previous_address, mode and the before/after maps", () => {
    const p = parseTerraformPlanFile(doc);
    expect(p.formatVersion).toBe("1.2");
    expect(p.terraformVersion).toBe("1.9.8");
    expect(p.resourceChanges).toHaveLength(2);
    const [first] = p.resourceChanges;
    expect(first?.previousAddress).toBe("aws_s3_bucket.data");
    expect(first?.before).toEqual({ bucket: "b", id: "b" });
  });

  it("reports moved managed resources, ignoring data sources", () => {
    expect(movedAddresses(parseTerraformPlanFile(doc))).toEqual([
      { address: "module.data.aws_s3_bucket.this", previousAddress: "aws_s3_bucket.data" },
    ]);
  });

  it("isNoOpPlan passes a clean refactor and ignores data-source reads", () => {
    expect(isNoOpPlan(parseTerraformPlanFile(doc))).toBe(true);
  });

  it("isNoOpPlan FAILS on an in-place update — the correction to '0 add/destroy/replace'", () => {
    // adopting a third-party module forces `enable_dns_hostnames`/a Name tag:
    // zero adds, zero destroys, zero replaces — and still not a no-op.
    const updated = JSON.stringify({
      // carried explicitly: without it the format_version gate below would
      // answer false on its own, and this test would stop exercising the
      // in-place-update rule it exists to pin.
      format_version: "1.2",
      resource_changes: [
        {
          address: "module.vpc.aws_vpc.this",
          mode: "managed",
          type: "aws_vpc",
          name: "this",
          change: {
            actions: ["update"],
            before: { enable_dns_hostnames: false },
            after: { enable_dns_hostnames: true },
            after_unknown: {},
          },
        },
      ],
    });
    expect(isNoOpPlan(parseTerraformPlanFile(updated))).toBe(false);
  });

  it("degrades to an empty change set rather than throwing on a plan-shaped stranger", () => {
    expect(parseTerraformPlanFile("{}").resourceChanges).toEqual([]);
    expect(parseTerraformPlanFile('{"resource_changes":"nope"}').resourceChanges).toEqual([]);
  });

  /**
   * #13h(b). The parser is lenient so a caller can degrade; `isNoOpPlan` is the
   * one place that turns the parse into a CLAIM, and `every()` over an empty
   * list is `true` — so before the gate, a document we could not read as a plan
   * came back "yes, pure no-op". The O1 oracle asserts exactly that value, so
   * the proof passed with nothing behind it.
   */
  describe("isNoOpPlan fails closed on a document that is not a plan", () => {
    it("refuses an empty object", () => {
      expect(isNoOpPlan(parseTerraformPlanFile("{}"))).toBe(false);
    });

    it("refuses a document with changes but no format_version", () => {
      // The realistic shape of the bug: output that looks plan-ish (a
      // truncated read, a wrapper, a future schema) still parses to something.
      const noVersion = JSON.stringify({
        resource_changes: [
          {
            address: "aws_s3_bucket.b",
            mode: "managed",
            type: "aws_s3_bucket",
            name: "b",
            change: { actions: ["no-op"], before: {}, after: {}, after_unknown: {} },
          },
        ],
      });
      expect(parseTerraformPlanFile(noVersion).resourceChanges).toHaveLength(1);
      expect(isNoOpPlan(parseTerraformPlanFile(noVersion))).toBe(false);
    });

    it("still accepts a REAL plan that happens to contain no managed resources", () => {
      // The gate must not turn "nothing to change" into a failure: that is a
      // legitimate plan, and the caller separates it from "moved nothing" with
      // movedAddresses.
      const empty = JSON.stringify({
        format_version: "1.2",
        terraform_version: "1.9.8",
        resource_changes: [],
      });
      expect(isNoOpPlan(parseTerraformPlanFile(empty))).toBe(true);
      expect(movedAddresses(parseTerraformPlanFile(empty))).toEqual([]);
    });
  });
});

describe("summaryFromPlanFile (a PlanSummary from `terraform show -json`)", () => {
  const rc = (
    address: string,
    actions: string[],
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    address,
    mode: "managed",
    type: address.split(".").at(-2),
    name: address.split(".").at(-1),
    change: { actions, before: {}, after: {}, after_unknown: {} },
    ...extra,
  });
  const summarise = (changes: Record<string, unknown>[]) =>
    summaryFromPlanFile(
      parseTerraformPlanFile(JSON.stringify({ format_version: "1.2", resource_changes: changes })),
    );

  it("counts creates, updates, deletes and a replace the way change_summary does", () => {
    const s = summarise([
      rc("aws_s3_bucket.a", ["create"]),
      rc("aws_s3_bucket.b", ["update"]),
      rc("aws_sqs_queue.c", ["delete"]),
      rc("aws_instance.d", ["delete", "create"]),
      rc("aws_instance.e", ["create", "delete"]),
      rc("aws_vpc.f", ["no-op"]),
    ]);
    // a replace is one add and one remove
    expect([s.add, s.change, s.destroy]).toEqual([3, 1, 3]);
    expect(s.changed.map((c) => `${c.address}:${c.action}`)).toEqual([
      "aws_s3_bucket.a:create",
      "aws_s3_bucket.b:update",
      "aws_sqs_queue.c:delete",
      "aws_instance.d:replace",
      "aws_instance.e:replace",
    ]);
    expect(s.destructive.map((c) => c.address)).toEqual([
      "aws_sqs_queue.c",
      "aws_instance.d",
      "aws_instance.e",
    ]);
    expect(s.hasDestroyOrReplace).toBe(true);
  });

  it("agrees with the event-stream parser on the same plan, so the verdict does not depend on the route", () => {
    const stream = [
      {
        type: "planned_change",
        change: { action: "replace", resource: { addr: "aws_db_instance.x" } },
      },
      {
        type: "planned_change",
        change: { action: "create", resource: { addr: "aws_s3_bucket.y" } },
      },
      { type: "change_summary", changes: { add: 2, change: 0, remove: 1 } },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n");
    const fromFile = summarise([
      rc("aws_db_instance.x", ["delete", "create"]),
      rc("aws_s3_bucket.y", ["create"]),
    ]);
    expect(fromFile).toEqual(parseTerraformPlanJson(stream));
  });

  it("keeps reads, no-ops, data sources and state-only forgets out of the changed set", () => {
    const s = summarise([
      rc("data.aws_caller_identity.me", ["read"], { mode: "data" }),
      rc("aws_vpc.a", ["no-op"]),
      rc("aws_vpc.b", ["forget"]),
      rc("aws_vpc.c", []),
    ]);
    expect(s.changed).toEqual([]);
    expect([s.add, s.change, s.destroy]).toEqual([0, 0, 0]);
    expect(s.hasDestroyOrReplace).toBe(false);
  });

  it("reports a relocation as a move, not as a change, and a moved-and-edited resource as both", () => {
    const s = summarise([
      rc("module.net.aws_vpc.main", ["no-op"], { previous_address: "aws_vpc.main" }),
      rc("module.net.aws_subnet.a", ["update"], { previous_address: "aws_subnet.a" }),
    ]);
    expect(s.moved).toEqual([
      { address: "module.net.aws_vpc.main", previousAddress: "aws_vpc.main" },
      { address: "module.net.aws_subnet.a", previousAddress: "aws_subnet.a" },
    ]);
    expect(s.changed.map((c) => c.address)).toEqual(["module.net.aws_subnet.a"]);
  });

  it("reads an action list it does not know as the worst thing it could be, never as nothing", () => {
    const s = summarise([rc("aws_db_instance.x", ["delete", "forget"])]);
    expect(s.destructive.map((d) => d.address)).toEqual(["aws_db_instance.x"]);
    expect(s.destroy).toBe(1);
  });
});
