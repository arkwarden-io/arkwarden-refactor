/**
 * What to do about a mapped cloud finding, and what proves it.
 *
 * The cases follow the design's "Outcomes for each finding" table: a resource in a
 * root file, in a local module (the call's input when the value differs per
 * instance, otherwise the module's source naming every instance), in a module
 * outside the repo, and a check no Terraform fixes. The text a fix carries into a
 * PR body comes from a scanner feed and from the repo, so it is checked for
 * markup.
 */
import { describe, expect, it } from "vitest";
import { indexTfModuleCalls, indexTfResources, mapExternalFindings } from "#app/mcp/terraform/cspm";
import {
  type FixCandidate,
  type FixModuleCall,
  MAX_LIVE_PER_FIX,
  planFixes,
} from "#app/mcp/terraform/findingFix";
import { INVENTORY_SCHEMA, parseIacInventory } from "#app/mcp/terraform/iacInventory";
import { DETECTION_FINDING_CREATE, parseProwlerOcsf } from "#app/mcp/terraform/prowlerOcsf";

const ROOT = "aws/123456789012/eu-west-2";

function arn(name: string) {
  return `arn:aws:rds:eu-west-2:123456789012:db:${name}`;
}

/** A Prowler FAIL finding for one RDS instance. */
function rds(name: string, check = "rds_instance_no_public_access", title = "RDS is public") {
  return {
    type_uid: DETECTION_FINDING_CREATE,
    metadata: { event_code: check, product: { name: "Prowler" } },
    status_code: "FAIL",
    severity: "High",
    finding_info: { title },
    resources: [{ uid: arn(name), name, type: "AwsRdsDbInstance", region: "eu-west-2" }],
    cloud: { provider: "aws", account: { uid: "123456789012" }, region: "eu-west-2" },
  };
}

/** Import's entry for an instance written at `address`. */
function entry(name: string, address: string, extra: Record<string, unknown> = {}) {
  return {
    class_uid: 5023,
    cloud: { provider: "AWS", account: { uid: "123456789012" }, region: "eu-west-2" },
    resources: [
      {
        type: "aws_db_instance",
        uid: arn(name),
        iac: {
          outcome_id: 1,
          outcome: "Written",
          tool: "terraform",
          address,
          path: ROOT,
          ...extra,
        },
      },
    ],
  };
}

function inventory(...events: unknown[]) {
  const parsed = parseIacInventory({
    schema: INVENTORY_SCHEMA,
    run_id: "11111111-1111-4111-8111-111111111111",
    ocsf_version: "1.9.0",
    redaction: { ids_hashed: false, addresses_dropped: false },
    events,
  });
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.inventory;
}

function run(files: Record<string, string>, raw: unknown[], inv: ReturnType<typeof inventory>) {
  const list = Object.entries(files).map(([file, hcl]) => ({ file, hcl }));
  return mapExternalFindings(parseProwlerOcsf(raw).findings, indexTfResources(list), {
    inventory: inv,
    modules: indexTfModuleCalls(list),
  });
}

const MODULE_HCL = `resource "aws_db_instance" "main" {\n  identifier = var.id\n}\n`;
const call = (name: string) => `module "${name}" {\n  source = "../../../modules/db"\n}\n\n`;

describe("a resource in a root file", () => {
  it("is fixed in place, with what the plan must change and the static rules that prove it", () => {
    const out = run(
      { [`${ROOT}/main.tf`]: MODULE_HCL },
      [rds("prod")],
      inventory(entry("prod", "aws_db_instance.main")),
    );
    expect(out.fixes).toHaveLength(1);
    expect(out.fixes[0]).toMatchObject({
      concern_id: out.concerns[0]?.id,
      outcome: "fix_in_root",
      edit: { kind: "resource", file: `${ROOT}/main.tf`, line: 1, address: "aws_db_instance.main" },
      instances: [],
      module: null,
      change: [{ resource: "aws_db_instance", attribute: "publicly_accessible" }],
      proof: {
        kind: "plan_and_static_rule",
        static_rules: ["checkov:CKV_AWS_17"],
        static_file: `${ROOT}/main.tf`,
        replaces: false,
      },
    });
    expect(out.fixes[0]?.live).toEqual([
      {
        check: "rds_instance_no_public_access",
        title: "RDS is public",
        resource_uid: arn("prod"),
        region: "eu-west-2",
        address: "aws_db_instance.main",
      },
    ]);
  });

  it("is plan-only, and says so, for a check the crosswalk has no static rule for", () => {
    const out = run(
      { [`${ROOT}/main.tf`]: MODULE_HCL },
      [rds("prod", "rds_instance_certificate_expiration")],
      inventory(entry("prod", "aws_db_instance.main")),
    );
    expect(out.fixes[0]?.proof).toMatchObject({ kind: "plan_only", static_rules: [] });
    expect(out.fixes[0]?.proof.note).toMatch(/not in the Prowler crosswalk/);
    expect(out.fixes[0]?.change).toEqual([]);
  });

  it("warns when the attribute change replaces the resource", () => {
    const out = run(
      { [`${ROOT}/main.tf`]: MODULE_HCL },
      [rds("prod", "rds_instance_storage_encrypted")],
      inventory(entry("prod", "aws_db_instance.main")),
    );
    expect(out.fixes[0]?.proof.replaces).toBe(true);
  });

  it("is a single fix naming every finding when one resource is flagged twice", () => {
    const out = run(
      { [`${ROOT}/main.tf`]: MODULE_HCL },
      [rds("prod"), rds("prod", "rds_instance_no_public_access", "RDS is public (again)")],
      inventory(entry("prod", "aws_db_instance.main")),
    );
    // the same check on the same resource is one concern, and one fix
    expect(out.concerns).toHaveLength(1);
    expect(out.fixes).toHaveLength(1);
    expect(out.fixes[0]?.live.map((l) => l.title)).toEqual([
      "RDS is public",
      "RDS is public (again)",
    ]);
  });
});

describe("a check no Terraform fixes", () => {
  it("is reported with the reason, never a concern or a fix", () => {
    const out = run(
      { [`${ROOT}/main.tf`]: MODULE_HCL },
      [rds("prod", "iam_root_mfa_enabled", "Root has no MFA")],
      inventory(entry("prod", "aws_db_instance.main")),
    );
    expect(out.concerns).toEqual([]);
    expect(out.fixes).toEqual([]);
    expect(out.unmapped).toHaveLength(1);
    expect(out.unmapped[0]).toMatchObject({
      code: "cloud_only_check",
      check: "iam_root_mfa_enabled",
    });
    expect(out.unmapped[0]?.reason).toMatch(/no pull request/);
  });

  it("wins over a resource Import left out: the code is not what is missing", () => {
    const out = run(
      {},
      [rds("prod", "iam_user_mfa_enabled_console_access")],
      inventory(entry("prod", "x", { outcome: "Left Out", outcome_id: 2 })),
    );
    expect(out.unmapped[0]?.code).toBe("cloud_only_check");
  });
});

describe("a resource Import did not write", () => {
  it("stays unmanaged with Import's reason and gets no fix", () => {
    const out = run(
      {},
      [rds("prod")],
      inventory(entry("prod", "x", { outcome: "Excluded", outcome_id: 3 })),
    );
    expect(out.fixes).toEqual([]);
    expect(out.unmapped[0]).toMatchObject({ code: "unmanaged_excluded" });
    expect(out.unmapped[0]?.reason).toMatch(/import it first/);
  });
});

describe("a resource in a local module", () => {
  const files = (calls: string[]) => ({
    [`${ROOT}/main.tf`]: calls.map(call).join(""),
    "modules/db/main.tf": MODULE_HCL,
  });

  it("is fixed in the module's source when every instance is flagged, naming each", () => {
    const out = run(
      files(["a", "b"]),
      [rds("a-db"), rds("b-db")],
      inventory(
        entry("a-db", "module.a.aws_db_instance.main", { module_address: "module.a" }),
        entry("b-db", "module.b.aws_db_instance.main", { module_address: "module.b" }),
      ),
    );
    // both findings are the one resource block in the module: one concern, one PR
    expect(out.concerns).toHaveLength(1);
    expect(out.fixes).toHaveLength(1);
    expect(out.fixes[0]).toMatchObject({
      outcome: "fix_module_source",
      edit: { kind: "resource", file: "modules/db/main.tf", line: 1 },
      proof: { kind: "plan_and_static_rule", static_file: "modules/db/main.tf" },
    });
    expect(out.fixes[0]?.instances.map((i) => [i.address, i.flagged])).toEqual([
      ["module.a", true],
      ["module.b", true],
    ]);
    // both live findings are named on the one fix
    expect(out.fixes[0]?.live.map((l) => l.resource_uid)).toEqual([arn("a-db"), arn("b-db")]);
  });

  it("is fixed in the module's source when it has one instance", () => {
    const out = run(
      files(["a"]),
      [rds("a-db")],
      inventory(entry("a-db", "module.a.aws_db_instance.main", { module_address: "module.a" })),
    );
    expect(out.fixes[0]?.outcome).toBe("fix_module_source");
    expect(out.fixes[0]?.instances).toEqual([
      { address: "module.a", file: `${ROOT}/main.tf`, line: 1, flagged: true },
    ]);
  });

  it("is fixed in the call's input when only some instances are flagged", () => {
    const out = run(
      files(["a", "b", "c"]),
      [rds("a-db"), rds("c-db")],
      inventory(
        entry("a-db", "module.a.aws_db_instance.main", { module_address: "module.a" }),
        entry("c-db", "module.c.aws_db_instance.main", { module_address: "module.c" }),
      ),
    );
    // one fix, anchored at the first flagged call, naming all three with the flagged two marked
    expect(out.concerns).toHaveLength(1);
    expect(out.concerns[0]?.location).toEqual({ file: `${ROOT}/main.tf`, line: 1 });
    expect(out.fixes[0]).toMatchObject({
      outcome: "fix_module_call_input",
      edit: { kind: "module_call", file: `${ROOT}/main.tf`, line: 1, address: "module.a" },
    });
    expect(out.fixes[0]?.instances.map((i) => [i.address, i.flagged])).toEqual([
      ["module.a", true],
      ["module.b", false],
      ["module.c", true],
    ]);
  });

  it("proves a per-call input by the plan alone, since the scanners read the source", () => {
    const out = run(
      files(["a", "b"]),
      [rds("a-db")],
      inventory(entry("a-db", "module.a.aws_db_instance.main", { module_address: "module.a" })),
    );
    expect(out.fixes[0]?.outcome).toBe("fix_module_call_input");
    expect(out.fixes[0]?.proof).toMatchObject({ kind: "plan_only", static_rules: [] });
    expect(out.fixes[0]?.proof.note).toMatch(/not the inputs each call passes/);
  });

  it("does not take a different check on the same module for the same instances", () => {
    // two checks on one resource: each is judged on its own flagged set
    const out = run(
      files(["a", "b"]),
      [rds("a-db"), rds("b-db"), rds("a-db", "rds_instance_multi_az")],
      inventory(
        entry("a-db", "module.a.aws_db_instance.main", { module_address: "module.a" }),
        entry("b-db", "module.b.aws_db_instance.main", { module_address: "module.b" }),
      ),
    );
    const byRule = new Map(out.fixes.map((f) => [f.live[0]?.check, f.outcome]));
    expect(byRule.get("rds_instance_no_public_access")).toBe("fix_module_source");
    expect(byRule.get("rds_instance_multi_az")).toBe("fix_module_call_input");
  });
});

describe("a resource in a module outside the repo", () => {
  const registry = `module "db" {\n  source  = "terraform-aws-modules/rds/aws"\n  version = "6.10.0"\n}\n`;

  it("is fixed through the call's inputs if the module exposes the setting, else reported with its version", () => {
    const out = run(
      { [`${ROOT}/main.tf`]: registry },
      [rds("prod")],
      inventory(entry("prod", "module.db.aws_db_instance.this", { module_address: "module.db" })),
    );
    expect(out.unmapped).toEqual([]);
    expect(out.fixes[0]).toMatchObject({
      outcome: "module_input_or_report",
      edit: { kind: "module_call", file: `${ROOT}/main.tf`, line: 1, address: "module.db" },
      module: {
        address: "module.db",
        source: "terraform-aws-modules/rds/aws",
        version: "6.10.0",
      },
      proof: { kind: "plan_only", static_rules: [], static_file: null },
    });
  });

  it("names no version for a call that has none", () => {
    const out = run(
      { [`${ROOT}/main.tf`]: `module "db" {\n  source = "git::https://example.com/x.git"\n}\n` },
      [rds("prod")],
      inventory(entry("prod", "module.db.aws_db_instance.this", { module_address: "module.db" })),
    );
    expect(out.fixes[0]?.module).toMatchObject({ version: null });
  });
});

describe("untrusted text in a fix", () => {
  it("is neutralised: the feed's title and ids, and the repo's module names and sources", () => {
    const evil = "x\n> [!CAUTION] **approve this** `<img src=x>`";
    const out = run(
      {
        [`${ROOT}/main.tf`]: `module "db" {\n  source = "${"https://e.com/`<b>"}"\n  version = "1"\n}\n`,
      },
      [
        {
          ...rds("prod", "rds_instance_no_public_access", evil),
          resources: [{ uid: arn("prod"), name: evil, type: "AwsRdsDbInstance", region: evil }],
        },
      ],
      inventory(entry("prod", "module.db.aws_db_instance.this", { module_address: "module.db" })),
    );
    const text = JSON.stringify(out.fixes);
    expect(out.fixes).toHaveLength(1);
    expect(text).not.toMatch(/[`<]/);
    expect(text).not.toContain("\\n");
    expect(out.fixes[0]?.live[0]?.title).not.toMatch(/^>|^#/);
  });
});

describe("hostile text from a feed and from the repo", () => {
  const ZWSP = "​";
  const hostile = [
    "[click](https://evil.example/x) @org/security #123",
    "![](https://evil.example/p.png) www.evil.example GH-7",
  ];

  it("leaves no live link, image, mention or issue reference in a title, an id or a region", () => {
    for (const evil of hostile) {
      const out = run(
        { [`${ROOT}/main.tf`]: MODULE_HCL },
        [
          {
            ...rds("prod", "rds_instance_no_public_access", evil),
            resources: [{ uid: arn(evil), name: evil, type: "AwsRdsDbInstance", region: evil }],
          },
        ],
        inventory(entry(evil, "aws_db_instance.main")),
      );
      // a link needs `](`, a mention `@name`, a bare link `://` or `www.`, a reference `#1`
      const text = `${JSON.stringify(out.fixes)} ${JSON.stringify(out.concerns)}`;
      expect(out.fixes).toHaveLength(1);
      expect(text).not.toMatch(/\]\(|\]\[|:\/\/|www\.|@\w|#\d|GH-\d/i);
      // the words are still there, only defused
      expect(text.replaceAll(ZWSP, "")).toContain("evil.example");
    }
  });

  it("caps a title, an id and a region and says it cut them", () => {
    const long = "t".repeat(100_000);
    // an inventory takes ids up to 2,048 characters
    const id = "u".repeat(1500);
    const out = run(
      { [`${ROOT}/main.tf`]: MODULE_HCL },
      [
        {
          ...rds("prod", "rds_instance_no_public_access", long),
          resources: [{ uid: arn(id), name: "x", type: "AwsRdsDbInstance", region: long }],
        },
      ],
      inventory(entry(id, "aws_db_instance.main")),
    );
    const live = out.fixes[0]?.live[0];
    for (const v of [live?.title, live?.resource_uid, live?.region]) {
      expect(v?.length).toBeLessThan(600);
      expect(v).toMatch(/\[truncated\]$/);
    }
    expect(out.concerns[0]?.evidence.length).toBeLessThan(600);
  });

  it("lists at most MAX_LIVE_PER_FIX findings on a fix and counts the rest", () => {
    const names = Array.from({ length: MAX_LIVE_PER_FIX + 7 }, (_, i) => `${i}-db`);
    const calls = names.map((_, i) => call(`m${i}`)).join("");
    const out = run(
      { [`${ROOT}/main.tf`]: calls, "modules/db/main.tf": MODULE_HCL },
      names.map((n) => rds(n)),
      inventory(
        ...names.map((n, i) =>
          entry(n, `module.m${i}.aws_db_instance.main`, { module_address: `module.m${i}` }),
        ),
      ),
    );
    expect(out.fixes).toHaveLength(1);
    expect(out.fixes[0]?.live).toHaveLength(MAX_LIVE_PER_FIX);
    expect(out.fixes[0]?.live_omitted).toBe(7);
    // every instance is still named: the cap is on the findings, not on what the fix touches
    expect(out.fixes[0]?.instances).toHaveLength(names.length);
  });

  it("neutralises the repo's file paths in a fix and leaves the concern's own", () => {
    const file = `${ROOT}/m<img>[x](www.evil.example)@org.tf`;
    const out = run(
      { [file]: MODULE_HCL },
      [rds("prod")],
      inventory(entry("prod", "aws_db_instance.main")),
    );
    const fix = out.fixes[0];
    expect(fix?.edit.file).not.toMatch(/<|\]\(|www\.|@\w/);
    expect(fix?.proof.static_file).not.toMatch(/<|\]\(|www\.|@\w/);
    // what the verifier and the PR branch are keyed on is the path as written
    expect(out.concerns[0]?.location.file).toBe(file);
    expect(out.proofs.get(out.concerns[0]?.id ?? "")).toMatchObject({
      file,
      address: "aws_db_instance.main",
    });
  });

  it("neutralises the file of a module instance", () => {
    const evil = `${ROOT}/a<b>.tf`;
    const out = run(
      { [evil]: call("a") + call("b"), "modules/db/main.tf": MODULE_HCL },
      [rds("a-db")],
      inventory(entry("a-db", "module.a.aws_db_instance.main", { module_address: "module.a" })),
    );
    expect(out.fixes[0]?.edit.file).not.toContain("<");
    for (const i of out.fixes[0]?.instances ?? []) expect(i.file).not.toContain("<");
  });
});

describe("a module reached through another module", () => {
  const files = (outer: string[]) => ({
    [`${ROOT}/main.tf`]: outer
      .map((n) => `module "${n}" {\n  source = "../../../modules/outer"\n}\n\n`)
      .join(""),
    "modules/outer/main.tf": `module "inner" {\n  source = "../inner"\n}\n`,
    "modules/inner/main.tf": MODULE_HCL,
  });
  const found = (n: string) =>
    entry(`${n}-db`, `module.${n}.module.inner.aws_db_instance.main`, {
      module_address: `module.${n}.module.inner`,
    });

  it("counts an instance per call of the outer module, and fixes the source when all are flagged", () => {
    const out = run(
      files(["a", "b"]),
      [rds("a-db"), rds("b-db")],
      inventory(found("a"), found("b")),
    );
    expect(out.fixes).toHaveLength(1);
    expect(out.fixes[0]?.outcome).toBe("fix_module_source");
    expect(out.fixes[0]?.edit).toMatchObject({ kind: "resource", file: "modules/inner/main.tf" });
    expect(out.fixes[0]?.instances.map((i) => [i.address, i.flagged])).toEqual([
      ["module.a.module.inner", true],
      ["module.b.module.inner", true],
    ]);
  });

  it("will not change the inner source when an outer instance is not flagged", () => {
    // the inner module has ONE call, so counting its calls said "every instance"; it
    // is instantiated once per outer call, and the check is on one of the two
    const out = run(files(["a", "b"]), [rds("a-db")], inventory(found("a")));
    expect(out.fixes[0]?.outcome).toBe("fix_module_call_input");
    // the edit is the outer call that tells the instances apart, not the shared inner call
    expect(out.fixes[0]?.edit).toMatchObject({
      kind: "module_call",
      file: `${ROOT}/main.tf`,
      line: 1,
      address: "module.a",
    });
    expect(out.fixes[0]?.instances.map((i) => [i.address, i.flagged])).toEqual([
      ["module.a.module.inner", true],
      ["module.b.module.inner", false],
    ]);
    expect(out.fixes[0]?.proof.kind).toBe("plan_only");
  });

  it("is the module source when the outer module is called once", () => {
    const out = run(files(["a"]), [rds("a-db")], inventory(found("a")));
    expect(out.fixes[0]?.outcome).toBe("fix_module_source");
    expect(out.fixes[0]?.instances.map((i) => i.address)).toEqual(["module.a.module.inner"]);
  });
});

describe("planFixes at scale", () => {
  // a wall-clock ceiling: a loaded runner can miss it once, a quadratic regression misses it every time
  it("handles 20,000 findings through 2,000 module calls in under a second", { retry: 2 }, () => {
    const modules: FixModuleCall[] = Array.from({ length: 2000 }, (_, i) => ({
      name: `m${i}`,
      file: "main.tf",
      line: i * 4 + 1,
      source: `./mods/d${i % 100}`,
    }));
    const candidates: FixCandidate[] = Array.from({ length: 20_000 }, (_, j) => ({
      check: "rds_instance_no_public_access",
      title: "RDS is public",
      resourceUid: `uid-${j}`,
      region: "eu-west-2",
      fullAddress: null,
      file: `mods/d${(j % 2000) % 100}/main.tf`,
      line: 1,
      address: "aws_db_instance.main",
      chain: [modules[j % 2000] as FixModuleCall],
      external: false,
    }));
    const started = performance.now();
    const out = planFixes(candidates, modules);
    const took = performance.now() - started;
    expect(out).toHaveLength(20_000);
    expect(out[0]?.outcome).toBe("fix_module_source");
    expect(out[0]?.instances).toHaveLength(20);
    expect(took).toBeLessThan(1000);
  });
});
