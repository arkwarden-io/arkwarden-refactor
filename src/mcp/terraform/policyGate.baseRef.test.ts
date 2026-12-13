import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PolicyRuleSpec } from "@arkwarden/policy-spec/spec";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { runConftest } from "#app/mcp/policy";
import { loadBaselineForRun } from "#app/mcp/terraform/baseline";
import { emitRego } from "#app/mcp/terraform/policyAuthor";
import { evaluatePolicyGate } from "#app/mcp/terraform/policyGate";
import { BaseRefUnavailableError } from "#app/utils/config/baseRefRead";

// Real git repositories, not a mocked `run`: the rule is "what the BASE ref
// says", and that lives entirely in git's behaviour.

const tempDirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A repo whose `main` holds `base`, checked out on a PR branch holding `head`
 *  (a null value deletes the file on the branch). */
function prRepo(
  base: Record<string, string>,
  head: Record<string, string | null>,
  opts: { commitHead?: boolean } = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-policy-base-"));
  tempDirs.push(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  const write = (files: Record<string, string | null>) => {
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(dir, rel);
      if (content === null) rmSync(abs, { force: true, recursive: true });
      else {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content);
      }
    }
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.invalid");
  git("config", "user.name", "t");
  write({ "README.md": "base\n", ...base });
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  // as a CI checkout has it: the base is read from the remote-tracking ref, never a local branch
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-q", "-b", "pr");
  write(head);
  if (opts.commitHead !== false) {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "pr");
  }
  return dir;
}

const RULE: PolicyRuleSpec = {
  id: "s3-sse-kms",
  title: "S3 buckets use KMS encryption",
  source_requirement: "Data at rest must be encrypted with a managed key.",
  resource_type: "aws_s3_bucket_server_side_encryption_configuration",
  attribute: "rule.apply_server_side_encryption_by_default.sse_algorithm",
  operator: "equals",
  value: "aws:kms",
  when_absent: "violation",
  severity: "high",
  theme: "encryption-at-rest",
  message: "S3 encryption must use aws:kms",
};

const sse = (name: string, algorithm: string) =>
  `resource "aws_s3_bucket_server_side_encryption_configuration" "${name}" {
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "${algorithm}"
    }
  }
}
`;

/** a conftest double that records the Rego it was handed. */
function recordingConftest() {
  const seen: string[] = [];
  const conftest = vi.fn<typeof runConftest>((_cwd, policyDir) => {
    seen.push(readFileSync(join(policyDir, "s3.rego"), "utf-8"));
    return { ok: true, result: { passed: true, failures: [], warnings: [], tested: 1 } };
  });
  return { conftest, seen };
}

const PLAN = JSON.stringify({ format_version: "1.2", planned_values: {}, resource_changes: [] });

describe("policy gate on a pull request — the Rego comes from the base ref", () => {
  it("applies the BASE policy when the PR edits it", () => {
    const cwd = prRepo(
      { "policy/s3.rego": "package main\n# strict\n" },
      { "policy/s3.rego": "package main\n# relaxed\n" },
    );
    writeFileSync(join(cwd, "plan.json"), PLAN); // the workflow's plan: untracked
    const { conftest, seen } = recordingConftest();
    const gate = evaluatePolicyGate(cwd, [], { baseRef: "main", tmpdir: cwd, conftest });
    expect(seen).toEqual(["package main\n# strict\n"]);
    expect(gate?.notes.join(" ")).toContain("applying the BASE policy/");
  });

  it("still applies the base policy when the PR deletes it", () => {
    const cwd = prRepo({ "policy/s3.rego": "package main\n# strict\n" }, { policy: null });
    writeFileSync(join(cwd, "plan.json"), PLAN);
    const { conftest, seen } = recordingConftest();
    evaluatePolicyGate(cwd, [], { baseRef: "main", tmpdir: cwd, conftest });
    expect(seen).toEqual(["package main\n# strict\n"]);
  });

  it("does not apply a policy the PR itself adds, and says so", () => {
    const cwd = prRepo({}, { "policy/s3.rego": "package main\n" });
    const { conftest } = recordingConftest();
    expect(evaluatePolicyGate(cwd, [], { baseRef: "main", conftest })).toBeUndefined();
    expect(conftest).not.toHaveBeenCalled();
  });

  it("uses this ref's policy with no base ref (not a pull request)", () => {
    const cwd = prRepo(
      { "policy/s3.rego": "package main\n# strict\n" },
      {
        "policy/s3.rego": "package main\n# edited on main\n",
      },
    );
    writeFileSync(join(cwd, "plan.json"), PLAN);
    const { conftest, seen } = recordingConftest();
    evaluatePolicyGate(cwd, [], { conftest });
    expect(seen).toEqual(["package main\n# edited on main\n"]);
  });
});

describe("policy gate — a plan JSON committed to the repository is not the workflow's plan", () => {
  it("ignores a committed plan.json and judges the configuration instead", () => {
    const passingPlan = PLAN;
    const cwd = prRepo({}, { "main.tf": sse("b", "AES256"), "plan.json": passingPlan });
    const gate = evaluatePolicyGate(cwd, [RULE], { baseRef: "main" });
    expect(gate?.cloudSource).toBe("static");
    expect(gate?.verdict).toBe("fail");
    expect(gate?.notes.join(" ")).toContain("plan.json is committed");
  });
});

describe("policy gate without a plan — only what the change adds or modifies is judged", () => {
  it("does not judge an unchanged resource, as a plan's no-op is not judged", () => {
    const cwd = prRepo({ "main.tf": sse("old", "AES256") }, { "README.md": "edited\n" });
    expect(evaluatePolicyGate(cwd, [RULE], { baseRef: "main" })?.verdict).toBe("pass");
  });

  it("judges a resource the change adds", () => {
    const cwd = prRepo(
      { "main.tf": sse("old", "AES256") },
      { "main.tf": sse("old", "AES256") + sse("new", "AES256") },
    );
    const gate = evaluatePolicyGate(cwd, [RULE], { baseRef: "main" });
    expect(gate?.violations.map((v) => v.resource)).toEqual([
      "aws_s3_bucket_server_side_encryption_configuration.new",
    ]);
  });

  it("judges a resource the change modifies, but not for whitespace alone", () => {
    const changed = prRepo({ "main.tf": sse("b", "aws:kms") }, { "main.tf": sse("b", "AES256") });
    expect(evaluatePolicyGate(changed, [RULE], { baseRef: "main" })?.verdict).toBe("fail");

    const reformatted = prRepo(
      { "main.tf": sse("b", "AES256") },
      { "main.tf": sse("b", "AES256").replace("rule {", "rule   {") },
    );
    expect(evaluatePolicyGate(reformatted, [RULE], { baseRef: "main" })?.verdict).toBe("pass");
  });

  it("does not read a resource moved to another file as new", () => {
    const cwd = prRepo(
      { "a.tf": sse("b", "AES256") },
      { "a.tf": null, "b.tf": sse("b", "AES256") },
    );
    expect(evaluatePolicyGate(cwd, [RULE], { baseRef: "main" })?.verdict).toBe("pass");
  });

  it("judges an uncommitted .tf the setup step generated", () => {
    const cwd = prRepo({}, { "gen.tf": sse("g", "AES256") }, { commitHead: false });
    expect(evaluatePolicyGate(cwd, [RULE], { baseRef: "main" })?.verdict).toBe("fail");
  });

  it("fails closed rather than judging against a base it cannot read", () => {
    const cwd = prRepo({ "main.tf": sse("old", "AES256") }, {});
    expect(() => evaluatePolicyGate(cwd, [RULE], { baseRef: "no-such-branch" })).toThrow(
      BaseRefUnavailableError,
    );
  });

  it("skips a resource with a literal count of zero", () => {
    const tf = sse("off", "AES256").replace("{\n", "{\n  count = 0\n");
    const cwd = prRepo({}, { "main.tf": tf });
    expect(evaluatePolicyGate(cwd, [RULE], { baseRef: "main" })?.verdict).toBe("pass");
  });
});

describe("loadBaselineForRun — the findings baseline comes from the base ref", () => {
  const baseline = (...keys: string[]) => JSON.stringify({ version: 1, keys });

  it("gates against the BASE baseline when the PR adds its own findings to it", () => {
    const cwd = prRepo(
      { ".arkwarden.baseline.json": baseline("k1") },
      { ".arkwarden.baseline.json": baseline("k1", "k2") },
    );
    const result = loadBaselineForRun(cwd, "main");
    expect([...(result.keys ?? [])]).toEqual(["k1"]);
    expect(result.note).toContain("BASE baseline");
  });

  it("applies no baseline when the PR is the one adding it", () => {
    const cwd = prRepo({}, { ".arkwarden.baseline.json": baseline("k1") });
    const result = loadBaselineForRun(cwd, "main");
    expect(result.keys).toBeNull();
    expect(result.note).toBeDefined();
  });

  it("is silent when the PR leaves the baseline alone", () => {
    const cwd = prRepo({ ".arkwarden.baseline.json": baseline("k1") }, {});
    expect(loadBaselineForRun(cwd, "main")).toEqual({ keys: new Set(["k1"]) });
  });

  it("fails closed rather than using this ref's copy when the base cannot be read", () => {
    const cwd = prRepo({}, { ".arkwarden.baseline.json": baseline("k1") });
    expect(() => loadBaselineForRun(cwd, "no-such-branch")).toThrow(BaseRefUnavailableError);
  });

  it("uses this ref's copy on a non-PR run", () => {
    // An explicit `undefined` falls through to the GITHUB_BASE_REF default, which
    // CI's own pull_request run sets — clear it so this is really a non-PR run.
    vi.stubEnv("GITHUB_BASE_REF", "");
    const cwd = prRepo({}, { ".arkwarden.baseline.json": baseline("k1") });
    expect(loadBaselineForRun(cwd, undefined)).toEqual({ keys: new Set(["k1"]) });
  });
});

describe("policy gate on a pull request — values that live outside the changed block", () => {
  const byVar = sse("b", "X").replace('"X"', "var.algorithm");
  const variable = (d: string) => `variable "algorithm" {\n  default = "${d}"\n}\n`;

  it("is inconclusive when only the variable feeding an unchanged block changed", () => {
    const cwd = prRepo(
      { "main.tf": byVar, "vars.tf": variable("aws:kms") },
      { "vars.tf": variable("AES256") },
    );
    expect(evaluatePolicyGate(cwd, [RULE], { baseRef: "main" })?.verdict).toBe("inconclusive");
  });

  it("skips that block when the change touched no Terraform at all", () => {
    const cwd = prRepo(
      { "main.tf": byVar, "vars.tf": variable("aws:kms") },
      { "README.md": "x\n" },
    );
    expect(evaluatePolicyGate(cwd, [RULE], { baseRef: "main" })?.verdict).toBe("pass");
  });

  it("is inconclusive for a registry module the change adds", () => {
    const mod = 'module "b" {\n  source = "terraform-aws-modules/s3-bucket/aws"\n}\n';
    const cwd = prRepo({ "main.tf": sse("ok", "aws:kms") }, { "mod.tf": mod });
    expect(evaluatePolicyGate(cwd, [RULE], { baseRef: "main" })?.verdict).toBe("inconclusive");
  });
});

describe("policy gate on a pull request — conftest's own config comes from the base ref", () => {
  it("runs conftest beside the BASE conftest.toml, not the PR's", () => {
    const cwd = prRepo(
      { "policy/s3.rego": "package main\n", "conftest.toml": 'namespace = ["main"]\n' },
      { "conftest.toml": 'namespace = ["nothing"]\n' },
    );
    writeFileSync(join(cwd, "plan.json"), PLAN);
    let toml = "";
    const conftest = vi.fn<typeof runConftest>((conftestCwd) => {
      toml = readFileSync(join(conftestCwd, "conftest.toml"), "utf-8");
      return { ok: true, result: { passed: true, failures: [], warnings: [], tested: 1 } };
    });
    evaluatePolicyGate(cwd, [], { baseRef: "main", tmpdir: cwd, conftest });
    expect(toml).toBe('namespace = ["main"]\n');
    // the base config picks its namespaces, so the gate does not override it
    expect(conftest.mock.calls[0]?.[3]).toEqual([]);
  });

  it("a PR cannot narrow the namespaces by adding a conftest.toml of its own", () => {
    const cwd = prRepo(
      { "policy/s3.rego": "package main\n" },
      { "conftest.toml": 'namespace = ["nothing"]\n' },
    );
    writeFileSync(join(cwd, "plan.json"), PLAN);
    const { conftest } = recordingConftest();
    const gate = evaluatePolicyGate(cwd, [], { baseRef: "main", tmpdir: cwd, conftest });
    expect(conftest.mock.calls[0]?.[3]).toEqual(["--all-namespaces"]);
    expect(gate?.notes.join(" ")).not.toContain("packages outside them");
  });
});

describe("policy gate on a pull request — inputs outside the working directory", () => {
  const callsModule = 'module "b" {\n  source = "../../modules/b"\n}\n';

  it("is inconclusive when only a local module outside the working directory changed", () => {
    const repo = prRepo(
      { "infra/prod/main.tf": callsModule, "modules/b/main.tf": sse("b", "aws:kms") },
      { "modules/b/main.tf": sse("b", "AES256") },
    );
    const gate = evaluatePolicyGate(join(repo, "infra/prod"), [RULE], { baseRef: "main" });
    expect(gate?.verdict).toBe("inconclusive");
    expect(gate?.inconclusive).toEqual([
      expect.objectContaining({ resource: "module.b", file: "main.tf" }),
    ]);
  });

  it("still passes when the change touched no Terraform anywhere", () => {
    const repo = prRepo(
      { "infra/prod/main.tf": callsModule, "modules/b/main.tf": sse("b", "aws:kms") },
      { "README.md": "edited\n" },
    );
    const gate = evaluatePolicyGate(join(repo, "infra/prod"), [RULE], { baseRef: "main" });
    expect(gate?.verdict).toBe("pass");
  });

  it("is inconclusive when a .tfvars in a parent directory feeds an unchanged block", () => {
    const byVar = sse("b", "X").replace('"X"', "var.algorithm");
    const repo = prRepo(
      { "infra/prod/main.tf": byVar, "infra/common.tfvars": 'algorithm = "aws:kms"\n' },
      { "infra/common.tfvars": 'algorithm = "AES256"\n' },
    );
    const gate = evaluatePolicyGate(join(repo, "infra/prod"), [RULE], { baseRef: "main" });
    expect(gate?.verdict).toBe("inconclusive");
  });
});

describe("policy gate on a pull request — a count or for_each fed from outside the block", () => {
  const counted = (algorithm: string) =>
    sse("b", algorithm).replace("{\n", "{\n  count = var.enabled ? 1 : 0\n");

  it("is inconclusive when an input flips an unchanged, violating block into being", () => {
    const cwd = prRepo(
      { "main.tf": counted("AES256"), "prod.tfvars": "enabled = false\n" },
      { "prod.tfvars": "enabled = true\n" },
    );
    const gate = evaluatePolicyGate(cwd, [RULE], { baseRef: "main" });
    expect(gate?.verdict).toBe("inconclusive");
    expect(gate?.inconclusive[0]?.reason).toContain("count");
  });

  it("says 'could not be evaluated', not 'violates', when the value could not be checked", () => {
    const naming: PolicyRuleSpec = {
      ...RULE,
      id: "sse-naming",
      operator: "matches",
      value: "^[a-z0-9:]+$",
      example_compliant: "aws:kms",
      example_violating: "AES 256",
    };
    const tooLong = "a".repeat(5000);
    const cwd = prRepo(
      { "main.tf": counted(tooLong), "prod.tfvars": "enabled = false\n" },
      { "prod.tfvars": "enabled = true\n" },
    );
    const gate = evaluatePolicyGate(cwd, [naming], { baseRef: "main" });
    expect(gate?.verdict).toBe("inconclusive");
    expect(gate?.inconclusive[0]?.reason).toMatch(/^could not be evaluated \(/);
  });

  it("but passes when that block's literal value complies", () => {
    const cwd = prRepo(
      { "main.tf": counted("aws:kms"), "prod.tfvars": "enabled = false\n" },
      { "prod.tfvars": "enabled = true\n" },
    );
    expect(evaluatePolicyGate(cwd, [RULE], { baseRef: "main" })?.verdict).toBe("pass");
  });
});

describe("policy gate on a pull request — the base ref cannot be read", () => {
  it("does not let the PR's own Rego pass the gate: it stops before conftest runs", () => {
    const cwd = prRepo({ "policy/s3.rego": "package main\n# strict\n" }, {});
    writeFileSync(join(cwd, "plan.json"), PLAN);
    const { conftest } = recordingConftest();
    expect(() =>
      evaluatePolicyGate(cwd, [], { baseRef: "no-such-branch", tmpdir: cwd, conftest }),
    ).toThrow(/could not be fetched/);
    expect(conftest).not.toHaveBeenCalled();
  });
});

describe("policy gate on a pull request — the Rego the Cloud's policy PR committed", () => {
  it("judges the rule from its Cloud spec even when the PR relaxes the emitted file's body", () => {
    const emitted = emitRego(RULE);
    const cwd = prRepo(
      { "policy/s3-sse-kms.rego": emitted },
      {
        // header kept, deny rules gone
        "policy/s3-sse-kms.rego": emitted.slice(0, emitted.indexOf("deny contains")),
        "main.tf": sse("b", "AES256"),
      },
    );
    const { conftest } = recordingConftest();
    const gate = evaluatePolicyGate(cwd, [RULE], { baseRef: "main", tmpdir: cwd, conftest });
    expect(gate?.verdict).toBe("fail");
    expect(gate?.violations.map((v) => v.rule_id)).toEqual(["policy:s3-sse-kms"]);
    // and not inconclusive for want of a plan: nothing of the repo's own is left
    expect(conftest).not.toHaveBeenCalled();
    expect(gate?.repo).toBeUndefined();
  });

  it("runs the BASE policy's own Rego without the emitted file, however the PR edits either", () => {
    const cwd = prRepo(
      { "policy/s3.rego": "package main\n# strict\n", "policy/s3-sse-kms.rego": emitRego(RULE) },
      { "policy/s3.rego": "package main\n# relaxed\n", "policy/s3-sse-kms.rego": null },
    );
    writeFileSync(join(cwd, "plan.json"), PLAN);
    const { conftest, seen } = recordingConftest();
    evaluatePolicyGate(cwd, [RULE], { baseRef: "main", tmpdir: cwd, conftest });
    expect(seen).toEqual(["package main\n# strict\n"]);
    expect(readdirSync(conftest.mock.calls[0]?.[1] as string)).toEqual(["s3.rego"]);
  });

  it("does not skip the emitted file when the Cloud's rules are unknown this run", () => {
    const cwd = prRepo({ "policy/s3-sse-kms.rego": emitRego(RULE) }, {});
    writeFileSync(join(cwd, "plan.json"), PLAN);
    const conftest = vi.fn<typeof runConftest>(() => ({
      ok: true,
      result: { passed: true, failures: [], warnings: [], tested: 1 },
    }));
    evaluatePolicyGate(cwd, null, { baseRef: "main", tmpdir: cwd, conftest });
    expect(readdirSync(conftest.mock.calls[0]?.[1] as string)).toEqual(["s3-sse-kms.rego"]);
  });
});
