import { type } from "arktype";
import { describe, expect, it } from "vitest";
import { detectDrift, PlanDocument } from "#app/mcp/terraform/planDrift";
import {
  REDACTED,
  REDACTED_CHANGED,
  redactPlan,
  redactPlanJson,
} from "#app/mcp/terraform/planRedact";

/** Every value that must never survive redaction. Each one sits where a real plan puts a secret. */
const CANARIES = {
  topLevel: "canary-top-level-password",
  nested: "canary-nested-endpoint-secret",
  inList: "canary-in-list-secret",
  inListSecond: "canary-in-list-second",
  priorState: "canary-prior-state-password",
  priorNested: "canary-prior-nested-secret",
  variable: "canary-sensitive-variable",
  variableDefault: "canary-variable-default",
  unlistedVariable: "canary-unlisted-variable",
  output: "canary-sensitive-output",
  plannedOutput: "canary-planned-output",
  outputChange: "canary-output-change",
  provider: "canary-provider-expression",
  generated: "canary-generated-config",
  named: "canary-named-by-heuristic",
  unmasked: "canary-no-mask",
  deferred: "canary-deferred-secret",
  action: "canary-action-config",
  unknownKey: "canary-unknown-top-level-key",
  masklessOutput: "canary-output-without-flag",
  configResource: "canary-config-resource-constant",
  configNested: "canary-config-nested-block-constant",
  configProvisioner: "canary-config-provisioner-constant",
  configOutput: "canary-config-output-constant",
  configModuleCall: "canary-config-module-call-constant",
  configInnerResource: "canary-config-child-module-resource",
  checkMessage: "canary-check-problem-message",
  checkExtra: "canary-check-unknown-field",
  priorStateExtra: "canary-prior-state-unknown-key",
};

function plan() {
  return {
    format_version: "1.2",
    terraform_version: "1.15.0",
    variables: {
      region: { value: "eu-west-2" },
      db_password: { value: CANARIES.variable },
      not_in_config: { value: CANARIES.unlistedVariable },
    },
    planned_values: {
      outputs: {
        endpoint: { sensitive: false, value: "db.example.internal" },
        admin: { sensitive: true, value: CANARIES.plannedOutput },
        noflag: { value: CANARIES.masklessOutput },
      },
      root_module: {
        resources: [
          {
            address: "aws_db_instance.main",
            values: { engine: "postgres", password: "ignored-by-mask-and-name" },
            sensitive_values: { password: true },
          },
        ],
        child_modules: [
          {
            address: "module.app",
            resources: [
              {
                address: "module.app.aws_thing.x",
                values: { settings: { token_hint: "visible", key: CANARIES.nested } },
                sensitive_values: { settings: { key: true } },
              },
            ],
          },
        ],
      },
    },
    resource_changes: [
      {
        address: "aws_db_instance.main",
        type: "aws_db_instance",
        name: "main",
        mode: "managed",
        change: {
          actions: ["update"],
          before: {
            engine: "postgres",
            instance_class: "db.t3.small",
            password: CANARIES.topLevel,
            connection: { host: "h", credentials: { user: "u", pass: CANARIES.nested } },
            users: [
              { name: "a", secret: CANARIES.inList },
              { name: "b", secret: CANARIES.inListSecond },
            ],
            tags: { env: "prod" },
          },
          after: {
            engine: "postgres",
            instance_class: "db.t3.large",
            password: CANARIES.topLevel,
            connection: { host: "h", credentials: { user: "u", pass: CANARIES.nested } },
            users: [
              { name: "a", secret: CANARIES.inList },
              { name: "b", secret: CANARIES.inListSecond },
            ],
            tags: { env: "prod" },
          },
          before_sensitive: {
            password: true,
            connection: { credentials: true },
            users: [{ secret: true }, { secret: true }],
            tags: {},
          },
          after_sensitive: {
            password: true,
            connection: { credentials: true },
            users: [{ secret: true }, { secret: true }],
            tags: {},
          },
          after_unknown: {},
        },
      },
      {
        address: "aws_secretsmanager_secret_version.s",
        type: "aws_secretsmanager_secret_version",
        name: "s",
        mode: "managed",
        change: {
          actions: ["update"],
          before: { secret_string: "old-secret-value", secret_id: "id-1" },
          after: { secret_string: "new-secret-value", secret_id: "id-1" },
          before_sensitive: { secret_string: true },
          after_sensitive: { secret_string: true },
        },
      },
      {
        address: "aws_thing.named",
        type: "aws_thing",
        name: "named",
        change: {
          actions: ["create"],
          before: null,
          after: { api_token: CANARIES.named, label: "ok" },
          before_sensitive: false,
          after_sensitive: {},
          generated_config: `resource "x" "y" { password = "${CANARIES.generated}" }`,
        },
      },
      {
        address: "aws_thing.legacy",
        type: "aws_thing",
        name: "legacy",
        change: {
          actions: ["update"],
          before: { blob: CANARIES.unmasked, size: 1 },
          after: { blob: CANARIES.unmasked, size: 2 },
        },
      },
    ],
    resource_drift: [
      {
        address: "aws_db_instance.main",
        change: {
          actions: ["update"],
          before: { password: CANARIES.priorState },
          after: { password: CANARIES.priorNested },
          before_sensitive: { password: true },
          after_sensitive: { password: true },
        },
      },
    ],
    output_changes: {
      admin: {
        actions: ["update"],
        before: CANARIES.outputChange,
        after: "after-output-secret",
        before_sensitive: true,
        after_sensitive: true,
      },
      endpoint: {
        actions: ["no-op"],
        before: "db.example.internal",
        after: "db.example.internal",
        before_sensitive: false,
        after_sensitive: false,
      },
    },
    prior_state: {
      format_version: "1.0",
      values: {
        outputs: { admin: { sensitive: true, value: CANARIES.output } },
        root_module: {
          resources: [
            {
              address: "aws_db_instance.main",
              values: { engine: "postgres", password: CANARIES.priorState },
              sensitive_values: { password: true },
            },
          ],
          child_modules: [
            {
              address: "module.app",
              resources: [
                {
                  address: "module.app.aws_thing.x",
                  values: { nested: { list: [CANARIES.priorNested, "ok"] } },
                  sensitive_values: { nested: { list: [true, false] } },
                },
              ],
            },
          ],
        },
      },
    },
    configuration: {
      provider_config: {
        aws: {
          name: "aws",
          expressions: {
            region: { constant_value: "eu-west-2" },
            access_key: { constant_value: CANARIES.provider },
          },
        },
      },
      root_module: {
        variables: {
          region: { default: "eu-west-2" },
          db_password: { sensitive: true, default: CANARIES.variableDefault },
        },
        resources: [
          {
            address: "aws_db_instance.main",
            expressions: {
              engine: { constant_value: "postgres" },
              password: { constant_value: CANARIES.configResource },
              identifier: { references: ["var.region", "var"] },
              // a nested block is an array of expression maps
              setting: [
                { name: { constant_value: "n" }, value: { constant_value: CANARIES.configNested } },
              ],
            },
            provisioners: [
              {
                type: "local-exec",
                expressions: { command: { constant_value: CANARIES.configProvisioner } },
              },
            ],
          },
        ],
        outputs: {
          conn: {
            expression: { constant_value: CANARIES.configOutput },
            sensitive: true,
          },
        },
        module_calls: {
          app: {
            source: "./app",
            expressions: { api_key: { constant_value: CANARIES.configModuleCall } },
            module: {
              variables: { inner: { sensitive: true, default: CANARIES.variableDefault } },
              resources: [
                {
                  address: "aws_thing.inner",
                  expressions: { token: { constant_value: CANARIES.configInnerResource } },
                },
              ],
            },
          },
        },
      },
    },
    checks: [
      {
        address: { kind: "resource", mode: "managed", type: "aws_x", name: "y" },
        status: "fail",
        instances: [
          {
            address: {
              kind: "resource",
              mode: "managed",
              type: "aws_x",
              name: "y",
              instance_key: "a",
            },
            status: "fail",
            problems: [{ message: `condition failed: password was ${CANARIES.checkMessage}` }],
            extra: CANARIES.checkExtra,
          },
        ],
        unexpected: CANARIES.checkExtra,
      },
    ],
    deferred_changes: [
      {
        reason: "provider_config_unknown",
        resource_change: {
          address: "aws_thing.deferred",
          change: {
            actions: ["create"],
            before: null,
            after: { value: CANARIES.deferred, name: "d" },
            before_sensitive: false,
            after_sensitive: { value: true },
          },
        },
      },
    ],
    action_invocations: [
      {
        address: "action.aws_lambda_invoke.run",
        type: "aws_lambda_invoke",
        config_values: { payload: CANARIES.action, function_name: "f" },
        config_sensitive: { payload: true },
      },
    ],
    some_future_key: { secret: CANARIES.unknownKey },
  };
}

function redacted() {
  return redactPlan(plan());
}

describe("redactPlan", () => {
  it("leaves no secret anywhere in the document", () => {
    const text = JSON.stringify(redacted());
    for (const [where, canary] of Object.entries(CANARIES)) {
      expect(text, `${where} survived redaction`).not.toContain(canary);
    }
  });

  it("removes top-level, nested and in-list sensitive values from a change, keeping the shape", () => {
    const rc = (redacted().resource_changes as any[])[0].change;
    expect(rc.before.password).toBe(REDACTED);
    expect(rc.before.connection).toEqual({ host: "h", credentials: REDACTED });
    expect(rc.before.users).toEqual([
      { name: "a", secret: REDACTED },
      { name: "b", secret: REDACTED },
    ]);
    // non-sensitive values and the rest of the document survive untouched
    expect(rc.before.engine).toBe("postgres");
    expect(rc.before.tags).toEqual({ env: "prod" });
    expect(rc.actions).toEqual(["update"]);
    expect(rc.after.instance_class).toBe("db.t3.large");
    expect(rc.before_sensitive).toEqual(plan().resource_changes[0]?.change.before_sensitive);
  });

  it("redacts a nested subtree masked deep inside planned values", () => {
    const mod = (redacted().planned_values as any).root_module.child_modules[0];
    expect(mod.resources[0].values.settings).toEqual({ token_hint: "visible", key: REDACTED });
    const root = (redacted().planned_values as any).root_module.resources[0];
    expect(root.values).toEqual({ engine: "postgres", password: REDACTED });
  });

  it("redacts prior_state resources, nested module lists and outputs", () => {
    const prior = (redacted().prior_state as any).values;
    expect(prior.root_module.resources[0].values).toEqual({
      engine: "postgres",
      password: REDACTED,
    });
    expect(prior.root_module.child_modules[0].resources[0].values).toEqual({
      nested: { list: [REDACTED, "ok"] },
    });
    expect(prior.outputs.admin).toEqual({ sensitive: true, value: REDACTED });
  });

  it("keeps a non-sensitive output and redacts sensitive and unflagged ones", () => {
    const outputs = (redacted().planned_values as any).outputs;
    expect(outputs.endpoint.value).toBe("db.example.internal");
    expect(outputs.admin.value).toBe(REDACTED);
    expect(outputs.noflag.value).toBe(REDACTED);
  });

  it("redacts output_changes by their boolean masks", () => {
    const changes = redacted().output_changes as any;
    expect(changes.admin.before).toBe(REDACTED);
    expect(changes.admin.after).toBe(REDACTED_CHANGED);
    expect(changes.endpoint.after).toBe("db.example.internal");
  });

  it("drops sensitive variable values and every variable the configuration does not list", () => {
    const vars = redacted().variables as any;
    expect(vars.region).toEqual({ value: "eu-west-2" });
    expect(vars.db_password).toEqual({ value: REDACTED });
    expect(vars.not_in_config).toEqual({ value: REDACTED });
  });

  it("drops every variable value when the plan has no configuration at all", () => {
    const noConfig: any = plan();
    delete noConfig.configuration;
    const vars = redactPlan(noConfig).variables as any;
    expect(vars.region.value).toBe(REDACTED);
  });

  it("drops sensitive variable defaults (including in child modules) and provider expressions", () => {
    const cfg = redacted().configuration as any;
    expect(cfg.root_module.variables.db_password.default).toBe(REDACTED);
    expect(cfg.root_module.variables.region.default).toBe("eu-west-2");
    expect(cfg.root_module.module_calls.app.module.variables.inner.default).toBe(REDACTED);
    expect(cfg.provider_config.aws.expressions).toBe(REDACTED);
    expect(cfg.provider_config.aws.name).toBe("aws");
  });

  it("replaces every constant_value in the configuration tree and keeps references", () => {
    const root = (redacted().configuration as any).root_module;
    const res = root.resources[0];
    expect(res.expressions.password).toEqual({ constant_value: REDACTED });
    expect(res.expressions.engine).toEqual({ constant_value: REDACTED });
    // a nested block (an array of expression maps)
    expect(res.expressions.setting).toEqual([
      { name: { constant_value: REDACTED }, value: { constant_value: REDACTED } },
    ]);
    // a provisioner
    expect(res.provisioners[0].expressions.command).toEqual({ constant_value: REDACTED });
    // references survive
    expect(res.expressions.identifier).toEqual({ references: ["var.region", "var"] });
    // an output's expression
    expect(root.outputs.conn.expression).toEqual({ constant_value: REDACTED });
    expect(root.outputs.conn.sensitive).toBe(true);
    // a module call's expressions, and a resource inside the called module
    expect(root.module_calls.app.expressions.api_key).toEqual({ constant_value: REDACTED });
    expect(root.module_calls.app.source).toBe("./app");
    expect(root.module_calls.app.module.resources[0].expressions.token).toEqual({
      constant_value: REDACTED,
    });
    expect(JSON.stringify(redacted().configuration)).not.toMatch(
      /"constant_value":"(?!\(sensitive)/,
    );
  });

  it("keeps only the status of each check and redacts its problem messages", () => {
    const checks = redacted().checks as any[];
    expect(checks).toHaveLength(1);
    expect(checks[0].status).toBe("fail");
    expect(checks[0].address).toEqual({
      kind: "resource",
      mode: "managed",
      type: "aws_x",
      name: "y",
    });
    expect(Object.keys(checks[0]).sort()).toEqual(["address", "instances", "status"]);
    const instance = checks[0].instances[0];
    expect(instance.status).toBe("fail");
    expect(instance.address.instance_key).toBe("a");
    expect(instance.problems).toEqual([{ message: REDACTED }]);
    expect(Object.keys(instance).sort()).toEqual(["address", "problems", "status"]);
  });

  it("drops unknown keys at the top level and inside prior_state and planned_values", () => {
    const input: any = plan();
    input.prior_state.surprise = { v: CANARIES.priorStateExtra };
    input.prior_state.values.surprise = CANARIES.priorStateExtra;
    input.planned_values.surprise = CANARIES.priorStateExtra;
    const out = redactPlan(input);
    expect(JSON.stringify(out)).not.toContain(CANARIES.priorStateExtra);
    expect(Object.keys(out).sort()).toEqual(
      [
        "action_invocations",
        "checks",
        "configuration",
        "deferred_changes",
        "format_version",
        "infraweaver_redacted",
        "output_changes",
        "planned_values",
        "prior_state",
        "resource_changes",
        "resource_drift",
        "terraform_version",
        "variables",
      ].sort(),
    );
  });

  it("redacts drift entries, deferred changes and action invocation config", () => {
    const out = redacted();
    expect((out.resource_drift as any[])[0].change.before.password).toBe(REDACTED);
    const deferred = (out.deferred_changes as any[])[0].resource_change.change.after;
    expect(deferred).toEqual({ value: REDACTED, name: "d" });
    expect((out.action_invocations as any[])[0].config_values).toEqual({
      payload: REDACTED,
      function_name: "f",
    });
  });

  it("redacts a secret-named string the provider did not mark, and the generated config", () => {
    const named = (redacted().resource_changes as any[])[2].change;
    expect(named.after).toEqual({ api_token: REDACTED, label: "ok" });
    expect(named.generated_config).toBe(REDACTED);
    expect(named.before).toBeNull();
  });

  it("redacts every attribute of a value that has no mask, keeping the keys", () => {
    const legacy = (redacted().resource_changes as any[])[3].change;
    expect(legacy.before).toEqual({ blob: REDACTED, size: REDACTED });
    expect(legacy.after).toEqual({ blob: REDACTED, size: REDACTED_CHANGED });
  });

  it("drops top-level keys it does not know and marks the document as redacted", () => {
    const out = redacted();
    expect("some_future_key" in out).toBe(false);
    expect(out.infraweaver_redacted).toBe(true);
    expect(out.format_version).toBe("1.2");
    expect(out.terraform_version).toBe("1.15.0");
  });

  it("marks a sensitive value that changed, and one that did not, differently", () => {
    const secret = (redacted().resource_changes as any[])[1].change;
    expect(secret.before.secret_string).toBe(REDACTED);
    expect(secret.after.secret_string).toBe(REDACTED_CHANGED);
    expect(secret.after.secret_id).toBe("id-1");
    const same = (redacted().resource_changes as any[])[0].change;
    expect(same.after.password).toBe(REDACTED);
  });

  it("does not modify its input", () => {
    const input = plan();
    const copy = JSON.stringify(input);
    redactPlan(input);
    expect(JSON.stringify(input)).toBe(copy);
  });

  it("is idempotent", () => {
    const once = redacted();
    expect(redactPlan(once)).toEqual(once);
  });

  it("rejects input that is not a JSON object", () => {
    expect(() => redactPlan([])).toThrow(/not a JSON object/);
    expect(() => redactPlan(null)).toThrow(/not a JSON object/);
    expect(() => redactPlanJson("{nope")).toThrow(/not valid JSON/);
  });

  it("does not echo the document in an error", () => {
    expect(() => redactPlanJson(`{"password": "${CANARIES.topLevel}"`)).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining(CANARIES.topLevel) }),
    );
  });

  it("still parses as a plan document and still shows drift", () => {
    const document = PlanDocument(JSON.parse(redactPlanJson(JSON.stringify(plan()))));
    expect(document instanceof type.errors).toBe(false);
    if (document instanceof type.errors) return;
    const drift = detectDrift(document);
    expect(drift.map((d) => d.address)).toContain("aws_db_instance.main");
    // the change that touches only a secret is still a change
    const secretOnly = drift.find((d) => d.address === "aws_secretsmanager_secret_version.s");
    expect(secretOnly?.changed_fields).toEqual(["secret_string"]);
    const main = drift.find((d) => d.address === "aws_db_instance.main");
    expect(main?.changed_fields).toEqual(["instance_class"]);
  });
});
