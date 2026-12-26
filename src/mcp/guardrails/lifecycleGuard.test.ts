// SPDX-License-Identifier: AGPL-3.0-only
import {
  filesLoadedBy,
  type GuardInfo,
  guardsOfDir,
  guardsOfModule,
  guardWeakened,
  type IgnoreInfo,
  ignoreChange,
  ignoresOfDir,
  localModuleCalls,
} from "#app/mcp/guardrails/lifecycleGuard";

const resource = (body: string, name = "main") =>
  `resource "aws_db_instance" "${name}" {\n${body}\n}`;
const guarded = (value: string) => resource(`  lifecycle {\n    prevent_destroy = ${value}\n  }`);
const guardOf = (hcl: string) =>
  guardsOfDir([{ path: "main.tf", hcl }]).get("aws_db_instance.main") as GuardInfo;
/** did changing the setting from `was` to `now` weaken it? */
const weakened = (was: string, now: string) =>
  guardWeakened(guardOf(guarded(was)), guardOf(guarded(now)));

describe("how a guard is read", () => {
  it.each([
    ["true", "on"],
    ['"true"', "on"],
    ["((true))", "on"],
    ["false", "off"],
    ['"false"', "off"],
    ["var.protect", "dynamic"],
  ])("reads %s as %s", (value, state) => {
    expect(guardOf(guarded(value)).state).toBe(state);
  });

  it("reads no setting at all as none", () => {
    expect(guardOf(resource("")).state).toBe("none");
  });

  it("ignores the name outside a `lifecycle` block, and a block with another name", () => {
    expect(guardOf(resource("  prevent_destroy = true")).state).toBe("none");
    expect(guardOf(resource("  timeouts {\n    prevent_destroy = true\n  }")).state).toBe("none");
    expect(guardOf(resource("  lifecycle {\n    create_before_destroy = true\n  }")).state).toBe(
      "none",
    );
  });

  it("reads only `resource` blocks with both labels", () => {
    const hcl = `data "aws_db_instance" "main" {}\nresource "aws_db_instance" {}`;
    expect(guardsOfDir([{ path: "main.tf", hcl }]).size).toBe(0);
  });
});

describe("two expressions", () => {
  it.each([
    ["spacing", "var.a && var.b", "var.a&&var.b"],
    ["a `//` comment", "var.a", "(var.a // why\n)"],
    ["a `#` comment", "var.a", "(var.a # why\n)"],
    ["a block comment", "var.a", "var.a /* why */"],
    ["spacing after a string", 'var.a == "x" && var.b', 'var.a == "x"&&var.b'],
    ["outer parentheses", "var.a", "((var.a))"],
    ["outer parentheses around a string with one", 'var.a == ")"', '(var.a == ")")'],
    ["outer parentheses around an escaped quote", 'var.a == "\\")"', '(var.a == "\\")")'],
  ])("are the same when they differ only in %s", (_name, was, now) => {
    expect(weakened(was, now)).toBe(false);
  });

  it.each([
    ["the text inside a string", 'var.a == "x y"', 'var.a == "xy"'],
    ["a comment marker inside a string", 'var.a == "#x"', 'var.a == "#y"'],
    ["what follows an escaped quote in a string", 'var.a == "\\" x"', 'var.a == "\\"x"'],
    ["what follows a block comment", "var.a /* c */ && var.b", "var.a"],
    ["which parts the parentheses group", "(var.a) || (var.b)", "var.a) || (var.b"],
    ["a division", "var.a / 2 > 0", "var.a"],
    ["the function called", "alltrue(var.a)", "anytrue(var.a)"],
  ])("differ when %s differs", (_name, was, now) => {
    expect(weakened(was, now)).toBe(true);
  });
});

describe("guardWeakened", () => {
  const on = guardOf(guarded("true"));
  const off = guardOf(guarded("false"));
  const none = guardOf(resource(""));
  const conditional = guardOf(guarded("var.a"));

  it("never weakens a guard that was off or unset", () => {
    for (const was of [off, none]) {
      for (const now of [on, off, none, conditional]) expect(guardWeakened(was, now)).toBe(false);
    }
  });

  it("weakens a guard that becomes unset, off or a condition", () => {
    for (const now of [off, none, conditional]) expect(guardWeakened(on, now)).toBe(true);
    for (const now of [off, none]) expect(guardWeakened(conditional, now)).toBe(true);
    expect(guardWeakened(on, on)).toBe(false);
    expect(guardWeakened(conditional, on)).toBe(false);
  });
});

const ignoring = (value: string) => resource(`  lifecycle {\n    ignore_changes = ${value}\n  }`);
const ignoreOf = (hcl: string, ...more: [string, string][]) =>
  ignoresOfDir(
    [["main.tf", hcl] as const, ...more].map(([path, text]) => ({ path, hcl: text })),
  ).get("aws_db_instance.main") as IgnoreInfo;
const change = (was: string, now: string) =>
  ignoreChange(ignoreOf(ignoring(was)), ignoreOf(ignoring(now)));

describe("what ignore_changes changed", () => {
  it.each([
    ["an attribute is removed", "[ami, tags]", "[tags]", "removed ami"],
    ["an attribute is added", "[tags]", "[tags, ami]", "added ami"],
    ["both", "[ami]", '[tags["Name"]]', 'removed ami; added tags["Name"]'],
    ["all is dropped", "all", "[]", "removed all"],
    ["all is narrowed to a list", "all", "[ami]", "removed all; added ami"],
    ["all is added", "[ami]", "all", "added all"],
    ["a list becomes an expression", "[ami]", "local.ignored", "changed to a different expression"],
    ["an expression changes", "local.a", "local.b", "changed to a different expression"],
  ])("says so when %s", (_name, was, now, said) => {
    expect(change(was, now)).toBe(said);
  });

  it.each([
    ["order", "[ami, tags]", "[tags, ami]"],
    ["spacing and lines", "[ami,tags]", "[\n      ami,\n      tags\n    ]"],
    ["comments", "[ami, tags]", "[\n ami, # why\n /* and */ tags // too\n ]"],
    ["the legacy quoted form", "[tags, ami]", '["tags", "ami"]'],
    ["a quoted key", '[tags["Name"]]', '["tags[\\"Name\\"]"]'],
    ["a trailing comma", "[ami]", "[ami,]"],
    ["a quoted all", "all", '"all"'],
    ["an expression's spacing", "concat(local.a, local.b)", "concat( local.a,local.b )"],
  ])("says nothing when only %s differs", (_name, was, now) => {
    expect(change(was, now)).toBeNull();
  });

  it("reads no setting as an empty list", () => {
    expect(ignoreChange(ignoreOf(resource("")), ignoreOf(ignoring("[]")))).toBeNull();
  });

  it("lets an override's list replace the base list", () => {
    const merged = ignoreOf(ignoring("[ami]"), ["override.tf", ignoring("[tags]")]);
    expect(ignoreChange(ignoreOf(ignoring("[tags]")), merged)).toBeNull();
  });

  // as `module_merge.go` does: `all` is never unset, and an empty list replaces nothing
  it.each([
    ["all under an override's list", "all", "[tags]", "all"],
    ["a list under an empty override", "[tags]", "[]", "[tags]"],
    ["a list under an override's all", "[tags]", "all", "all"],
  ])("keeps %s", (_name, base, override, effective) => {
    const merged = ignoreOf(ignoring(base), ["override.tf", ignoring(override)]);
    expect(ignoreChange(ignoreOf(ignoring(effective)), merged)).toBeNull();
  });

  it("keeps the base list when an override does not mention it", () => {
    const merged = ignoreOf(ignoring("[ami]"), ["override.tf", guarded("true")]);
    expect(merged.attrs).toEqual(["ami"]);
  });
});

describe("override files", () => {
  const state = (files: [string, string][]) =>
    guardsOfDir(files.map(([path, hcl]) => ({ path, hcl }))).get("aws_db_instance.main")?.state;

  it.each([
    "override.tf",
    "a_override.tf",
    "infra/override.tf",
    "override.tofu",
    "override.tf.json",
    "a_override.tofu.json",
  ])("applies %s after the base files", (path) => {
    expect(
      state([
        [path, guarded("false")],
        ["z.tf", guarded("true")],
      ]),
    ).toBe("off");
  });

  it.each(["myoverride.tf", "override.tf.bak", "override_x.tf"])(
    "reads %s as a base file",
    (path) => {
      expect(
        state([
          [path, guarded("false")],
          ["z.tf", guarded("true")],
        ]),
      ).toBe("on");
    },
  );

  it("applies them in file name order, whatever directory or order they come in", () => {
    const later: [string, string] = ["a/b_override.tf", guarded("false")];
    const earlier: [string, string] = ["z/a_override.tf", guarded("true")];
    const base: [string, string] = ["main.tf", resource("")];
    expect(state([base, later, earlier])).toBe("off");
    expect(state([base, earlier, later])).toBe("off");
  });

  it("leaves the setting alone when an override does not mention it", () => {
    expect(
      state([
        ["main.tf", guarded("true")],
        ["override.tf", resource("")],
      ]),
    ).toBe("on");
  });

  it("does not declare a resource the base files do not", () => {
    expect(state([["override.tf", guarded("true")]])).toBeUndefined();
  });
});

describe("the files each binary loads", () => {
  const files = ["a.tf", "a.tofu", "b.tf.json", "b.tofu.json", "c.tf", "c.tofu.json"].map(
    (path) => ({ path }),
  );
  const paths = (binary: "terraform" | "opentofu") =>
    filesLoadedBy(files, binary).map((f) => f.path);

  it("gives Terraform no `.tofu` file", () => {
    expect(paths("terraform")).toEqual(["a.tf", "b.tf.json", "c.tf"]);
  });

  it("gives OpenTofu a `.tofu` file in place of the `.tf` file of the same name and form", () => {
    expect(paths("opentofu")).toEqual(["a.tofu", "b.tofu.json", "c.tf", "c.tofu.json"]);
  });
});

describe("local modules", () => {
  const call = (name: string, source: string) => `module "${name}" {\n  source = "${source}"\n}`;

  it("names the directory each local call points at, leaving out what cannot be read", () => {
    const hcl = [
      call("a", "./modules/a/"),
      call("b", "../shared"),
      call("out", "../../elsewhere"),
      call("parent", "../.."),
      call("remote", "terraform-aws-modules/vpc/aws"),
    ].join("\n");
    expect([...localModuleCalls([{ path: "env/main.tf", hcl }], "env")]).toEqual([
      ["a", "env/modules/a"],
      ["b", "shared"],
    ]);
  });

  it("takes the source an override file sets, whatever order the files come in", () => {
    const over = (hcl: string) =>
      Object.fromEntries(
        localModuleCalls(
          [
            { path: "env/a_override.tf", hcl },
            { path: "env/main.tf", hcl: call("a", "./modules/a") },
          ],
          "env",
        ),
      );
    expect(over(call("a", "terraform-aws-modules/vpc/aws"))).toEqual({});
    expect(over(call("a", "./modules/b"))).toEqual({ a: "env/modules/b" });
    expect(over('module "a" {\n  source = var.where\n}')).toEqual({});
    expect(over('module "a" {\n  size = 1\n}')).toEqual({ a: "env/modules/a" });
    expect(over(call("new", "./modules/n"))).toEqual({ a: "env/modules/a" });
  });

  it("stops at a module that calls itself", () => {
    const hcl = `${guarded("true")}\n${call("again", "./")}`;
    const guards = guardsOfModule(() => [{ path: "m/main.tf", hcl }], "m");
    expect(guards.size).toBe(6);
    expect(guards.has(`${"module.again.".repeat(5)}aws_db_instance.main`)).toBe(true);
  });
});
