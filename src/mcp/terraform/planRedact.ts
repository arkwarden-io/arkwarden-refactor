/**
 * Strip every sensitive value out of a `terraform show -json` plan document, so
 * the job that runs the agent can read the plan without the credentials that
 * produced it, and without the secrets the plan carries.
 *
 * WHY THIS EXISTS. A drift or remediation workflow needs a plan, and a plan needs
 * cloud credentials. Running the agent in the same job leaves live credentials
 * (and an OIDC minting token) in reach of a prompt-injected agent. The fix is a
 * job boundary: the job that holds the credentials runs `terraform plan`,
 * redacts it with this module, and hands over only the redacted document. The raw
 * plan never leaves that job.
 *
 * WHAT IS REMOVED. Terraform marks sensitive values itself: every `change` has
 * `before_sensitive` / `after_sensitive` masks, every state/planned resource has a
 * `sensitive_values` mask, outputs carry a `sensitive` flag, and an action
 * invocation carries `config_sensitive`. A mask mirrors the value's shape: `true`
 * is a sensitive subtree, an object or array recurses, and an absent key or
 * `false` is not sensitive. Beyond the masks:
 *   - variable values are dropped when the configuration marks the variable
 *     sensitive, and for every variable the configuration does not list (or when
 *     there is no configuration), because `variables` has no mask of its own and
 *     an unknown variable must not be assumed safe;
 *   - a sensitive variable's `default` in the configuration is dropped;
 *   - every `constant_value` anywhere in the configuration (resource, nested
 *     block, provisioner, module call, output) is replaced, keeping `references`:
 *     the configuration holds expressions as written, so a hard-coded secret
 *     sits there with no mask;
 *   - `checks` keep only addresses and statuses, and a problem's message (free
 *     text that can echo a value) is replaced;
 *   - provider configuration expressions are dropped (credentials live there);
 *   - generated import configuration (`generated_config`) is dropped;
 *   - a value with no mask at all (a plan from a Terraform that predates masks)
 *     has every attribute redacted rather than passed through;
 *   - top-level keys this module does not know are dropped, so a future
 *     Terraform key cannot carry a value past the redaction;
 *   - as a second layer, a string whose attribute NAME says it is a secret
 *     (password, token, private_key, ...) is redacted even when the provider did
 *     not mark it sensitive.
 *
 * WHAT IS KEPT. The shape: every key, every address, every action, the resource
 * types and names, and the non-sensitive values, so the drift reader still sees
 * what changed. A sensitive value becomes a marker string. When a sensitive value
 * differs between `before` and `after` the `after` marker says so, so a change
 * that touches only a secret still reads as a change (Terraform's own plan output
 * makes the same disclosure).
 *
 * WHAT IT CANNOT DO. A secret in a value the provider did not mark sensitive and
 * whose attribute name does not give it away (a password inside `user_data`, say)
 * passes through. That is the same exposure the plan output in the credentials
 * job's own log has, which is why the name heuristic is there as a net.
 *
 * Pure: JSON in, JSON out. No filesystem and no network.
 */

/** What a redacted value is replaced with. */
export const REDACTED = "(sensitive value)";
/** What a redacted `after` value is replaced with when it differs from `before`. */
export const REDACTED_CHANGED = "(sensitive value, changed)";

type Json = unknown;
type Obj = Record<string, unknown>;

/** attribute names that mark a string as a secret even when the provider did not */
const SECRET_NAME =
  /(?:^|_)(?:password|passwd|passphrase|private_key|api_key|apikey|access_key|secret_key|secret_access_key|secret_string|secret_value|connection_string)(?:$|_)|(?:^|_)(?:token|secret|credentials?)$/i;

/** the top-level keys of a plan document this module knows how to redact */
const KNOWN_TOP_LEVEL = new Set([
  "format_version",
  "terraform_version",
  "timestamp",
  "applyable",
  "complete",
  "errored",
  "variables",
  "planned_values",
  "proposed_unknown",
  "resource_changes",
  "resource_drift",
  "output_changes",
  "prior_state",
  "configuration",
  "relevant_attributes",
  "checks",
  "action_invocations",
  "deferred_changes",
]);

/** the known top-level keys that carry no values to redact: versions, flags, addresses */
const PASSTHROUGH_TOP_LEVEL = new Set([
  "format_version",
  "terraform_version",
  "timestamp",
  "applyable",
  "complete",
  "errored",
  "proposed_unknown",
  "relevant_attributes",
]);

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** a marker for a present value; absent and null stay as they are */
function mark(value: Json): Json {
  return value === undefined || value === null ? value : REDACTED;
}

/** the mask for one child of a value: absent means not sensitive */
function childMask(mask: unknown, key: string | number): unknown {
  if (Array.isArray(mask)) return typeof key === "number" ? mask[key] : undefined;
  if (isObj(mask)) return mask[String(key)];
  return undefined;
}

function secretNamed(name: string | undefined, ...values: Json[]): boolean {
  return (
    name !== undefined &&
    SECRET_NAME.test(name) &&
    values.some((v) => typeof v === "string" && v !== "")
  );
}

/** Redact one value against one mask. `name` is the attribute it sits under. */
function redactOne(value: Json, mask: unknown, name?: string): Json {
  if (mask === true || secretNamed(name, value)) return mark(value);
  if (Array.isArray(value)) return value.map((v, i) => redactOne(v, childMask(mask, i), name));
  if (isObj(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, redactOne(v, childMask(mask, k), k)]),
    );
  }
  return value;
}

/**
 * Redact a before/after pair together, so a sensitive value that changed is
 * distinguishable from one that did not. Either side's mask marks a path
 * sensitive.
 */
function redactPair(
  before: Json,
  after: Json,
  beforeMask: unknown,
  afterMask: unknown,
  name?: string,
): [Json, Json] {
  const sensitive = beforeMask === true || afterMask === true || secretNamed(name, before, after);
  if (sensitive) {
    const changed =
      before !== undefined && before !== null && JSON.stringify(before) !== JSON.stringify(after);
    return [
      mark(before),
      after === undefined || after === null ? after : changed ? REDACTED_CHANGED : REDACTED,
    ];
  }
  if (isObj(before) && isObj(after)) {
    const b: Obj = {};
    const a: Obj = {};
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const [bv, av] = redactPair(
        before[key],
        after[key],
        childMask(beforeMask, key),
        childMask(afterMask, key),
        key,
      );
      if (key in before) b[key] = bv;
      if (key in after) a[key] = av;
    }
    return [b, a];
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const b: Json[] = [];
    const a: Json[] = [];
    for (let i = 0; i < Math.max(before.length, after.length); i++) {
      const [bv, av] = redactPair(
        before[i],
        after[i],
        childMask(beforeMask, i),
        childMask(afterMask, i),
        name,
      );
      if (i < before.length) b.push(bv);
      if (i < after.length) a.push(av);
    }
    return [b, a];
  }
  return [redactOne(before, beforeMask, name), redactOne(after, afterMask, name)];
}

/**
 * The mask to use for a value: the one the plan gave, or, when it gave none for
 * a present value, a mask that redacts every top-level attribute.
 */
function maskOrAll(value: Json, mask: unknown): unknown {
  if (mask !== undefined || value === undefined || value === null) return mask;
  return isObj(value) ? Object.fromEntries(Object.keys(value).map((k) => [k, true])) : true;
}

/**
 * Redact one `change` object (resource_changes, resource_drift and deferred
 * changes share the shape).
 */
function redactChange(change: Obj): Obj {
  const out: Obj = { ...change };
  if ("generated_config" in change) out.generated_config = REDACTED;
  if (!("before" in change) && !("after" in change)) return out;
  const [b, a] = redactPair(
    change.before,
    change.after,
    maskOrAll(change.before, change.before_sensitive),
    maskOrAll(change.after, change.after_sensitive),
  );
  if ("before" in change) out.before = b;
  if ("after" in change) out.after = a;
  return out;
}

/** a `resource_changes[]` / `resource_drift[]` entry */
function redactResourceChange(rc: unknown): unknown {
  if (!isObj(rc) || !isObj(rc.change)) return rc;
  return { ...rc, change: redactChange(rc.change) };
}

/** a `values.root_module` tree: resources carry `values` + `sensitive_values` */
function redactModule(mod: unknown): unknown {
  if (!isObj(mod)) return mod;
  const out: Obj = { ...mod };
  if (Array.isArray(mod.resources)) {
    out.resources = mod.resources.map((r) =>
      isObj(r) && "values" in r
        ? { ...r, values: redactOne(r.values, maskOrAll(r.values, r.sensitive_values)) }
        : r,
    );
  }
  if (Array.isArray(mod.child_modules)) out.child_modules = mod.child_modules.map(redactModule);
  return out;
}

/** a `values` block: root_module plus outputs (`{ sensitive, value }`) */
function redactValues(values: unknown): unknown {
  if (!isObj(values)) return values;
  // only `root_module` and `outputs` are known; any other key is dropped
  const out: Obj = {};
  if ("root_module" in values) out.root_module = redactModule(values.root_module);
  if (isObj(values.outputs)) {
    out.outputs = Object.fromEntries(
      Object.entries(values.outputs).map(([name, output]) => [
        name,
        // an output with no `sensitive: false` is not known to be safe
        isObj(output) && "value" in output && output.sensitive !== false
          ? { ...output, value: mark(output.value) }
          : output,
      ]),
    );
  }
  return out;
}

/** the root variables the configuration lists, and which of them it marks sensitive */
function variableFlags(configuration: unknown): { known: Set<string>; sensitive: Set<string> } {
  const known = new Set<string>();
  const sensitive = new Set<string>();
  const root = isObj(configuration) ? configuration.root_module : undefined;
  const vars = isObj(root) ? root.variables : undefined;
  if (isObj(vars)) {
    for (const [name, v] of Object.entries(vars)) {
      known.add(name);
      if (isObj(v) && v.sensitive === true) sensitive.add(name);
    }
  }
  return { known, sensitive };
}

/** root variable values: dropped when sensitive, and when sensitivity is unknowable */
function redactVariables(variables: unknown, configuration: unknown): unknown {
  if (!isObj(variables)) return variables;
  const { known, sensitive } = variableFlags(configuration);
  return Object.fromEntries(
    Object.entries(variables).map(([name, v]) => [
      name,
      isObj(v) && "value" in v && (sensitive.has(name) || !known.has(name))
        ? { ...v, value: mark(v.value) }
        : v,
    ]),
  );
}

/**
 * Replace every `constant_value` anywhere under `node` with the marker, keeping
 * `references` and the rest of the expression. The configuration holds the
 * expressions as WRITTEN, so a literal secret in a resource argument, a nested
 * block, a provisioner, a module call or an output is a `constant_value`, and no
 * sensitivity mask covers it.
 */
function redactConstants(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(redactConstants);
  if (!isObj(node)) return node;
  return Object.fromEntries(
    Object.entries(node).map(([k, v]) => [
      k,
      k === "constant_value" ? REDACTED : redactConstants(v),
    ]),
  );
}

function redactConfigModule(mod: Obj): Obj {
  const out: Obj = { ...mod };
  if (isObj(mod.variables)) {
    out.variables = Object.fromEntries(
      Object.entries(mod.variables).map(([name, v]) => [
        name,
        isObj(v) && v.sensitive === true && "default" in v ? { ...v, default: REDACTED } : v,
      ]),
    );
  }
  if (isObj(mod.module_calls)) {
    out.module_calls = Object.fromEntries(
      Object.entries(mod.module_calls).map(([name, call]) => [
        name,
        isObj(call) && isObj(call.module)
          ? { ...call, module: redactConfigModule(call.module) }
          : call,
      ]),
    );
  }
  return out;
}

/**
 * The configuration: every `constant_value` in the tree is replaced, sensitive
 * variables' defaults are dropped, and provider expressions are dropped whole.
 */
function redactConfiguration(configuration: unknown): unknown {
  if (!isObj(configuration)) return configuration;
  // variable defaults live under `default`, not `constant_value`, so the module
  // pass below still has to handle them
  const out: Obj = redactConstants(configuration) as Obj;
  if (isObj(out.provider_config)) {
    out.provider_config = Object.fromEntries(
      Object.entries(out.provider_config).map(([name, cfg]) => [
        name,
        isObj(cfg) && "expressions" in cfg ? { ...cfg, expressions: REDACTED } : cfg,
      ]),
    );
  }
  if (isObj(out.root_module)) out.root_module = redactConfigModule(out.root_module);
  return out;
}

/**
 * One entry of `checks`: the address and status of the check and of each of its
 * instances, and nothing else. A problem's message is free text that can echo a
 * value, so each one is kept as a count of redacted messages.
 */
function redactCheck(check: unknown): unknown {
  if (!isObj(check)) return check;
  const out: Obj = {};
  if ("address" in check) out.address = check.address;
  if ("status" in check) out.status = check.status;
  if (Array.isArray(check.instances)) {
    out.instances = check.instances.map((instance) => {
      if (!isObj(instance)) return instance;
      const kept: Obj = {};
      if ("address" in instance) kept.address = instance.address;
      if ("status" in instance) kept.status = instance.status;
      if (Array.isArray(instance.problems)) {
        kept.problems = instance.problems.map(() => ({ message: REDACTED }));
      }
      return kept;
    });
  }
  return out;
}

/** `action_invocations[]` carry `config_values` with a `config_sensitive` mask */
function redactActionInvocation(inv: unknown): unknown {
  if (!isObj(inv) || !("config_values" in inv)) return inv;
  return {
    ...inv,
    config_values: redactOne(inv.config_values, maskOrAll(inv.config_values, inv.config_sensitive)),
  };
}

/**
 * An output change's masks are booleans: `before_sensitive: true` marks the
 * whole before value. A missing mask on a present value redacts it.
 */
function redactOutputChange(change: Obj): Obj {
  const out: Obj = { ...change };
  const [b, a] = redactPair(
    change.before,
    change.after,
    maskOrAll(change.before, change.before_sensitive),
    maskOrAll(change.after, change.after_sensitive),
  );
  if ("before" in change) out.before = b;
  if ("after" in change) out.after = a;
  return out;
}

function mapValues(value: unknown, fn: (v: unknown) => unknown): unknown {
  return isObj(value)
    ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fn(v)]))
    : value;
}

/**
 * Redact a parsed `terraform show -json` plan document. Returns a new document;
 * the input is not modified. Throws when the input is not a JSON object (there
 * is nothing safe to emit for it).
 */
export function redactPlan(plan: unknown): Obj {
  if (!isObj(plan)) throw new Error("plan document is not a JSON object");
  const out: Obj = {};
  for (const [key, value] of Object.entries(plan)) {
    if (!KNOWN_TOP_LEVEL.has(key)) continue;
    const list = (fn: (v: unknown) => unknown) => (Array.isArray(value) ? value.map(fn) : value);
    switch (key) {
      case "variables":
        out[key] = redactVariables(value, plan.configuration);
        break;
      case "planned_values":
        out[key] = redactValues(value);
        break;
      case "prior_state":
        // versions and redacted values only; any other key is dropped
        out[key] = isObj(value)
          ? Object.fromEntries([
              ...["format_version", "terraform_version"]
                .filter((k) => k in value)
                .map((k) => [k, value[k]]),
              ...("values" in value ? [["values", redactValues(value.values)]] : []),
            ])
          : value;
        break;
      case "resource_changes":
      case "resource_drift":
        out[key] = list(redactResourceChange);
        break;
      case "deferred_changes":
        out[key] = list((d) =>
          isObj(d) && "resource_change" in d
            ? { ...d, resource_change: redactResourceChange(d.resource_change) }
            : d,
        );
        break;
      case "output_changes":
        out[key] = mapValues(value, (c) => (isObj(c) ? redactOutputChange(c) : c));
        break;
      case "configuration":
        out[key] = redactConfiguration(value);
        break;
      case "action_invocations":
        out[key] = list(redactActionInvocation);
        break;
      case "checks":
        out[key] = list(redactCheck);
        break;
      default:
        // default-deny: only the keys that hold no values pass through unchanged
        if (PASSTHROUGH_TOP_LEVEL.has(key)) out[key] = value;
    }
  }
  out.infraweaver_redacted = true;
  return out;
}

/** Parse, redact and re-serialise a plan document. */
export function redactPlanJson(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("plan document is not valid JSON");
  }
  return `${JSON.stringify(redactPlan(parsed), null, 2)}\n`;
}
