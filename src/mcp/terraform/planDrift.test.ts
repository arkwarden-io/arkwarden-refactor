import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildDriftStatement,
  classifyForgotten,
  comparesWithConfiguration,
  detectDrift,
  detectForgotten,
  driftToConcerns,
  filterProviderNoise,
  isSupportedPlanFormat,
  type LocationResolver,
  PlanDocument,
  summarizeActionInvocations,
} from "#app/mcp/terraform/planDrift";

const doc = (changes: { address: string; actions: string[] }[]) =>
  PlanDocument.assert({
    resource_changes: changes.map((c) => ({
      address: c.address,
      type: c.address.split(".")[0],
      name: c.address.split(".")[1],
      change: { actions: c.actions },
    })),
  });

describe("detectDrift", () => {
  it("ignores a clean (no-op) plan", () => {
    expect(detectDrift(doc([{ address: "aws_s3_bucket.logs", actions: ["no-op"] }]))).toEqual([]);
    expect(detectDrift(doc([{ address: "aws_s3_bucket.logs", actions: ["read"] }]))).toEqual([]);
  });

  it("classifies each mutating change into a drift kind", () => {
    const items = detectDrift(
      doc([
        { address: "aws_s3_bucket.logs", actions: ["update"] },
        { address: "aws_security_group.web", actions: ["delete"] },
        { address: "aws_instance.api", actions: ["create"] },
        { address: "aws_db_instance.main", actions: ["delete", "create"] },
      ]),
    );
    expect(items.map((i) => [i.address, i.kind])).toEqual([
      ["aws_s3_bucket.logs", "modified"],
      ["aws_security_group.web", "deleted"],
      ["aws_instance.api", "recreated"],
      ["aws_db_instance.main", "replaced"],
    ]);
  });

  it("handles an empty / no-resource_changes document", () => {
    expect(detectDrift(PlanDocument.assert({}))).toEqual([]);
  });
});

describe("resource_drift (what a refresh found changed since the last apply)", () => {
  const change = (address: string, actions: string[]) => ({ address, change: { actions } });
  const fixture = (name: string) =>
    PlanDocument.assert(
      JSON.parse(
        readFileSync(
          new URL(
            `../../../test/fixtures/vendor/opentofu-opentofu-moved/tree/${name}/plan.json`,
            import.meta.url,
          ),
          "utf8",
        ),
      ),
    );

  it("reports the drift of a refresh-only plan, which carries no resource_changes", () => {
    const refreshOnly = PlanDocument.assert({
      resource_drift: [
        {
          address: "aws_s3_bucket.logs",
          change: { actions: ["update"], before: { acl: "private" }, after: { acl: "public" } },
        },
        change("aws_instance.api", ["delete"]),
      ],
    });
    expect(detectDrift(refreshOnly).map((i) => [i.address, i.kind, i.changed_fields])).toEqual([
      ["aws_s3_bucket.logs", "modified", ["acl"]],
      ["aws_instance.api", "deleted", null],
    ]);
    expect(comparesWithConfiguration(refreshOnly)).toBe(false);
  });

  it("counts a change listed in both arrays once, as the plan would reconcile it", () => {
    const plan = PlanDocument.assert({
      resource_drift: [change("aws_instance.api", ["delete"])],
      resource_changes: [change("aws_instance.api", ["create"])],
    });
    expect(detectDrift(plan).map((i) => [i.address, i.kind])).toEqual([
      ["aws_instance.api", "recreated"],
    ]);
    expect(comparesWithConfiguration(plan)).toBe(true);
  });

  it("does not report drift the plan compared with the code and found nothing to change", () => {
    const plan = PlanDocument.assert({
      resource_drift: [change("aws_autoscaling_group.web", ["update"])],
      resource_changes: [change("aws_autoscaling_group.web", ["no-op"])],
    });
    expect(detectDrift(plan)).toEqual([]);
  });

  it("reads real plans: one item per drifted resource, none for a move", () => {
    expect(detectDrift(fixture("moved_with_drift")).map((i) => i.address)).toEqual([
      "tfcoremock_simple_resource.base_after",
      "tfcoremock_simple_resource.dependent",
    ]);
    expect(detectDrift(fixture("moved_with_refresh_only"))).toEqual([]);
  });
});

describe("driftToConcerns", () => {
  const resolve: LocationResolver = (address) =>
    address === "aws_s3_bucket.logs" ? { file: "main.tf", line: 2 } : null;

  it("maps a located drift item to a reviewer-source correctness concern", () => {
    const [item] = detectDrift(doc([{ address: "aws_s3_bucket.logs", actions: ["update"] }]));
    const { concerns, unlocated } = driftToConcerns(item ? [item] : [], resolve);
    expect(unlocated).toHaveLength(0);
    const c = concerns[0];
    expect(c?.source).toBe("reviewer");
    expect(c?.category).toBe("correctness");
    expect(c?.severity).toBe("medium");
    expect(c?.location).toEqual({ file: "main.tf", line: 2 });
    expect(c?.rule_id).toBe("reviewer:drift-modified-aws_s3_bucket.logs");
    expect(c?.evidence).toMatch(/drifted from code/);
  });

  it("scores a destroy/replace drift higher than a config change", () => {
    const items = detectDrift(
      doc([{ address: "aws_s3_bucket.logs", actions: ["delete", "create"] }]),
    );
    const { concerns } = driftToConcerns(items, () => ({ file: "main.tf", line: 2 }));
    expect(concerns[0]?.severity).toBe("high");
  });

  it("reports a drift item with no matching code as unlocated, never a concern", () => {
    const items = detectDrift(doc([{ address: "aws_instance.gone", actions: ["delete"] }]));
    const { concerns, unlocated } = driftToConcerns(items, resolve);
    expect(concerns).toHaveLength(0);
    expect(unlocated[0]?.address).toBe("aws_instance.gone");
  });
});

describe("plan format_version tolerance (Terraform 1.10-1.16 currency)", () => {
  it("accepts every 1.x document form, present or absent", () => {
    // Terraform adds keys to the document form additively, so an unknown 1.x
    // minor must parse — forward-compat is the default, not an opt-in.
    for (const v of [undefined, "1.0", "1.1", "1.2", "1.9"]) {
      expect(isSupportedPlanFormat(v), `format_version ${v} must parse`).toBe(true);
    }
  });

  it("flags a MAJOR bump rather than trusting a parse it never validated", () => {
    expect(isSupportedPlanFormat("2.0")).toBe(false);
    expect(isSupportedPlanFormat("nonsense")).toBe(false);
  });

  it("tolerates unknown keys anywhere in the document", () => {
    const parsed = PlanDocument.assert({
      format_version: "1.2",
      terraform_version: "1.15.0",
      action_invocations: [{ address: "action.notify.x" }],
      resource_changes: [
        { address: "aws_s3_bucket.a", change: { actions: ["update"], after: { x: 1 } } },
      ],
    });
    expect(detectDrift(parsed)).toHaveLength(1);
  });
});

describe("forget is a coverage gap, not drift (Terraform removed / OpenTofu destroy=false)", () => {
  it("never reports a forget as drift — the cloud object is unchanged", () => {
    // Reporting it as a destroy would be a false positive: nothing is destroyed.
    expect(detectDrift(doc([{ address: "aws_s3_bucket.keep", actions: ["forget"] }]))).toEqual([]);
  });

  it("reports the forgotten address so the blind spot is stated", () => {
    const d = doc([
      { address: "aws_s3_bucket.keep", actions: ["forget"] },
      { address: "aws_instance.web", actions: ["update"] },
    ]);
    expect(detectForgotten(d)).toEqual(["aws_s3_bucket.keep"]);
    // and the genuine drift alongside it is still reported normally.
    expect(detectDrift(d).map((i) => i.address)).toEqual(["aws_instance.web"]);
  });

  it("is empty for a plan with no state-only removals", () => {
    expect(detectForgotten(doc([{ address: "aws_instance.web", actions: ["update"] }]))).toEqual(
      [],
    );
  });

  it("marks a STATEFUL forget — a database leaving management is a needs-human fact", () => {
    const d = doc([
      { address: "aws_db_instance.main", actions: ["forget"] },
      { address: "aws_security_group.web", actions: ["forget"] },
    ]);
    expect(classifyForgotten(d)).toEqual([
      { address: "aws_db_instance.main", type: "aws_db_instance", stateful: true },
      { address: "aws_security_group.web", type: "aws_security_group", stateful: false },
    ]);
  });

  it("derives the type from the ADDRESS for a module-nested forget with no declared type", () => {
    const d = PlanDocument.assert({
      resource_changes: [
        { address: "module.data.aws_db_instance.main", change: { actions: ["forget"] } },
      ],
    });
    expect(classifyForgotten(d)).toEqual([
      { address: "module.data.aws_db_instance.main", type: "aws_db_instance", stateful: true },
    ]);
  });

  /**
   * A for_each key may contain a dot, and the instance key rides on the address.
   * A naive split-on-`.` reads `main["eu.west"]` as type `main["eu` — so a
   * DATABASE leaving management would classify stateful: false and silently
   * skip the needs-human escalation. The type parse must strip the key first.
   */
  it("classifies a stateful forget whose for_each key contains a dot", () => {
    const d = PlanDocument.assert({
      resource_changes: [
        { address: 'module.data.aws_db_instance.main["eu.west"]', change: { actions: ["forget"] } },
      ],
    });
    expect(classifyForgotten(d)).toEqual([
      {
        address: 'module.data.aws_db_instance.main["eu.west"]',
        type: "aws_db_instance",
        stateful: true,
      },
    ]);
  });
});

describe("ephemeral lifecycle ops are never CRUD (TF 1.10 ephemeral values)", () => {
  it("classifies open/renew/close as non-mutating — a secret handshake is not drift", () => {
    for (const action of ["open", "renew", "close"]) {
      expect(
        detectDrift(
          doc([{ address: "ephemeral.aws_secretsmanager_secret_version.db", actions: [action] }]),
        ),
      ).toEqual([]);
    }
  });
});

describe("provider-noise filter — auditable, never a false no-drift", () => {
  const update = (address: string, before: unknown, after: unknown) =>
    PlanDocument.assert({
      resource_changes: [
        {
          address,
          type: address.split(".")[0],
          name: address.split(".")[1],
          change: { actions: ["update"], before, after },
        },
      ],
    });

  it("filters an update whose ENTIRE diff is a provider-computed field, and lists why", () => {
    const items = detectDrift(
      update(
        "aws_s3_bucket.logs",
        { tags_all: { a: "1" }, acl: "private" },
        { tags_all: { a: "2" }, acl: "private" },
      ),
    );
    const { kept, filtered } = filterProviderNoise(items);
    expect(kept).toEqual([]);
    expect(filtered).toEqual([
      { address: "aws_s3_bucket.logs", kind: "modified", fields: ["tags_all"] },
    ]);
  });

  it("KEEPS a mixed diff — one real field beside the noise means it is drift", () => {
    const items = detectDrift(
      update(
        "aws_s3_bucket.logs",
        { tags_all: { a: "1" }, acl: "private" },
        { tags_all: { a: "2" }, acl: "public-read" },
      ),
    );
    const { kept, filtered } = filterProviderNoise(items);
    expect(kept.map((i) => i.address)).toEqual(["aws_s3_bucket.logs"]);
    expect(kept[0]?.changed_fields).toEqual(["acl", "tags_all"]);
    expect(filtered).toEqual([]);
  });

  it("never filters a delete/replace, whatever the fields say", () => {
    const d = PlanDocument.assert({
      resource_changes: [
        {
          address: "aws_s3_bucket.logs",
          type: "aws_s3_bucket",
          change: { actions: ["delete"], before: { tags_all: { a: "1" } }, after: null },
        },
      ],
    });
    const { kept, filtered } = filterProviderNoise(detectDrift(d));
    expect(kept).toHaveLength(1);
    expect(filtered).toEqual([]);
  });

  it("never filters an update the plan carried no diffable before/after for", () => {
    // No before/after ⇒ the filter cannot PROVE noise ⇒ it keeps the item.
    const items = detectDrift(doc([{ address: "aws_s3_bucket.logs", actions: ["update"] }]));
    expect(items[0]?.changed_fields).toBeNull();
    const { kept, filtered } = filterProviderNoise(items);
    expect(kept).toHaveLength(1);
    expect(filtered).toEqual([]);
  });

  it("noise fields are PER-PROVIDER — aws tags_all does not excuse another provider's field", () => {
    const items = detectDrift(update("acme_widget.w", { tags_all: "x" }, { tags_all: "y" }));
    const { kept } = filterProviderNoise(items);
    expect(kept).toHaveLength(1);
  });

  it("google's computed label merges are default noise", () => {
    const items = detectDrift(
      update(
        "google_compute_instance.vm",
        { effective_labels: { env: "a" }, terraform_labels: { env: "a" } },
        { effective_labels: { env: "b" }, terraform_labels: { env: "b" } },
      ),
    );
    const { kept, filtered } = filterProviderNoise(items);
    expect(kept).toEqual([]);
    expect(filtered[0]?.fields).toEqual(["effective_labels", "terraform_labels"]);
  });

  it("operator-supplied extra fields extend, never replace, the defaults", () => {
    const items = detectDrift(
      update(
        "aws_instance.api",
        { last_seen: "1", tags_all: {} },
        { last_seen: "2", tags_all: {} },
      ),
    );
    expect(filterProviderNoise(items).kept).toHaveLength(1); // last_seen is not default noise
    expect(filterProviderNoise(items, ["last_seen"]).kept).toEqual([]);
  });
});

describe("action_invocations (TF 1.15 — the runtime counterpart of imperative-action-trigger)", () => {
  it("summarizes each invocation with its trigger, tolerating absent detail", () => {
    const d = PlanDocument.assert({
      action_invocations: [
        {
          address: "action.aws_lambda_invoke.notify",
          type: "aws_lambda_invoke",
          lifecycle_action_trigger: {
            triggering_resource_address: "aws_instance.web",
            action_trigger_event: "after_create",
          },
        },
        { address: "action.aws_ssm_command.patch" },
      ],
    });
    expect(summarizeActionInvocations(d)).toEqual([
      {
        address: "action.aws_lambda_invoke.notify",
        action_type: "aws_lambda_invoke",
        triggered_by: "aws_instance.web",
        event: "after_create",
      },
      {
        address: "action.aws_ssm_command.patch",
        action_type: null,
        triggered_by: null,
        event: null,
      },
    ]);
  });

  it("is empty for a pre-1.15 document", () => {
    expect(summarizeActionInvocations(PlanDocument.assert({}))).toEqual([]);
  });
});

describe("buildDriftStatement — the signed claim, bounds included", () => {
  const forgotten = [{ address: "aws_db_instance.d", type: "aws_db_instance", stateful: true }];

  it("asserts live-matches-code ONLY for a clean, fully-readable plan", () => {
    const s = buildDriftStatement({
      sourceFile: "plan.json",
      kept: [],
      filtered: [],
      forgotten: [],
      unlocated: 0,
    });
    expect(s.asserts).toMatch(/matched the committed configuration/);
    expect(s.detected).toBe(0);
  });

  it("claims only the last applied state for a clean refresh-only plan, never the code", () => {
    const s = buildDriftStatement({
      sourceFile: "plan.json",
      kept: [],
      filtered: [],
      forgotten: [],
      unlocated: 0,
      comparedWithConfiguration: false,
    });
    expect(s.asserts).toContain("matched the last applied state");
    expect(s.asserts).not.toContain("matched the committed configuration");
    expect(s.does_not_assert).toContain("not compared with the committed configuration");
  });

  it("asserts only the detection when drift is present", () => {
    const s = buildDriftStatement({
      sourceFile: "plan.json",
      kept: detectDrift(doc([{ address: "aws_instance.web", actions: ["update"] }])),
      filtered: [],
      forgotten: [],
      unlocated: 0,
    });
    expect(s.asserts).toMatch(/1 resource\(s\) had drifted/);
    expect(s.by_kind.modified).toBe(1);
  });

  it("a coverage gap forces INCONCLUSIVE — never a silent 'no drift'", () => {
    const s = buildDriftStatement({
      sourceFile: "plan.json",
      kept: [],
      filtered: [],
      forgotten: [],
      unlocated: 0,
      coverageGaps: ["format_version 2.0 — this parser reads 1.x"],
    });
    expect(s.asserts).toMatch(/INCONCLUSIVE/);
    expect(s.asserts).not.toMatch(/matched the committed configuration/);
  });

  it("carries the forgotten blind spot INSIDE the claim's own bounds", () => {
    const s = buildDriftStatement({
      sourceFile: "plan.json",
      kept: [],
      filtered: [],
      forgotten,
      unlocated: 0,
    });
    expect(s.forgotten).toEqual(forgotten);
    expect(s.does_not_assert).toMatch(/dropped from management/);
  });

  it("names the noise filtering in does_not_assert so the exclusion is auditable", () => {
    const s = buildDriftStatement({
      sourceFile: "plan.json",
      kept: [],
      filtered: [{ address: "aws_s3_bucket.b", kind: "modified", fields: ["tags_all"] }],
      forgotten: [],
      unlocated: 0,
    });
    expect(s.noise_filtered).toHaveLength(1);
    expect(s.does_not_assert).toMatch(/provider-computed noise/);
  });
});
