import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// terraform itself is stubbed: these tests are about what the engine reads from
// the tree, and about when it asks terraform to init. Validate answers the way
// it does for a module init could not install.
const calls = vi.hoisted(() => [] as { args: string[]; cwd: string }[]);
// what `terraform init` answers, when a test makes it fail
const initFailure = vi.hoisted(() => ({ stderr: null as string | null }));
// how `terraform validate` answers: its normal error document, or nothing at all
const validateAnswer = vi.hoisted(() => ({ mode: "diagnostics" as "diagnostics" | "killed" }));
vi.mock("#app/mcp/terraform/subprocess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/subprocess")>();
  const stub = (args: string[], cwd: string) => {
    calls.push({ args, cwd });
    if (args[0] === "init" && initFailure.stderr !== null) {
      return { status: 1, stdout: "", stderr: initFailure.stderr, missing: false };
    }
    if (args[0] !== "validate") return { status: 0, stdout: "", stderr: "", missing: false };
    if (validateAnswer.mode === "killed") {
      return { status: 137, stdout: "", stderr: "Killed", missing: false };
    }
    return {
      status: 1,
      stdout: JSON.stringify({
        diagnostics: [{ severity: "error", summary: "Module not installed", detail: "" }],
      }),
      stderr: "",
      missing: false,
    };
  };
  return {
    ...actual,
    runTfAsync: async (a: string[], c: string) => stub(a, c),
    // a synchronous terraform call blocks the tool server for its whole run
    runTf: () => {
      throw new Error("validate spawned terraform synchronously");
    },
  };
});

const { initFailures, resetTerraformInitCache, scanValidate } = await import(
  "#app/mcp/terraform/scanners"
);
const { markTreeUntrusted, resetTreeTrust } = await import("#app/mcp/terraform/treeTrust");

const PROVIDER = `terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 5.0" }
  }
}

provider "aws" {}
`;

let dir: string;
const write = (rel: string, text: string) => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const initsIn = (rel: string) =>
  calls.filter((c) => c.args[0] === "init" && c.cwd === join(dir, rel)).length;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "iw-validate-"));
  calls.length = 0;
  resetTerraformInitCache();
  write("modules/s3/main.tf", 'resource "aws_s3_bucket" "this" {\n  bucket = var.name\n}\n');
  write("modules/s3/variables.tf", 'variable "name" {\n  type = string\n}\n');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  initFailure.stderr = null;
  validateAnswer.mode = "diagnostics";
  resetTreeTrust();
});

describe("scanValidate — a root whose init failed", () => {
  it("keeps init's own explanation, so the reason is not lost to a shallow pass", async () => {
    initFailure.stderr = [
      "╷",
      "│ Error: Failed to query available provider packages",
      "│ ",
      "│ Could not retrieve the list of available versions for provider hashicorp/aws: no available",
      "│ releases match the given constraints >= 6.42.0, ~> 5.0",
      "╵",
    ].join("\n");
    write("env/dev/main.tf", PROVIDER);
    await scanValidate(dir);
    expect(initFailures(dir)).toEqual([
      {
        root: "env/dev",
        error:
          "Error: Failed to query available provider packages — Could not retrieve the list of " +
          "available versions for provider hashicorp/aws: no available releases match the given " +
          "constraints >= 6.42.0, ~> 5.0",
      },
    ]);
  });
});

describe("scanValidate — a validate that produced no report", () => {
  it("counts the root as unvalidated instead of valid", async () => {
    validateAnswer.mode = "killed";
    write("env/dev/main.tf", PROVIDER);

    const out = await scanValidate(dir);

    expect(out.ran).toBe(false);
    expect(out.unvalidated).toBeGreaterThan(0);
    expect(out.skipped_reason).toContain("without a report");
  });
});

describe("scanValidate — local module sources", () => {
  it("fails a local source that resolves to no configuration", async () => {
    write(
      "env/dev/main.tf",
      `${PROVIDER}\nmodule "data" {\n  source = "./modules/s3"\n  name   = "dev-data"\n}\n`,
    );
    const out = await scanValidate(dir);
    const missing = out.concerns.filter(
      (c) => c.rule_id === "terraform-validate:Unreadable module directory",
    );
    expect(missing).toHaveLength(1);
    expect(missing[0]?.location).toEqual({ file: "env/dev/main.tf", line: 9 });
    expect(missing[0]?.evidence).toContain("env/dev/modules/s3");
    expect(missing[0]?.severity).toBe("high");
  });

  it("passes the same call with the source written relative to its root", async () => {
    write(
      "env/dev/main.tf",
      `${PROVIDER}\nmodule "data" {\n  source = "../../modules/s3"\n  name   = "dev-data"\n}\n`,
    );
    expect((await scanValidate(dir)).concerns).toEqual([]);
  });

  it("follows local modules into the modules they call", async () => {
    write("env/dev/main.tf", `${PROVIDER}\nmodule "app" {\n  source = "../../modules/app"\n}\n`);
    write("modules/app/main.tf", 'module "logs" {\n  source = "./logging"\n}\n');
    const out = await scanValidate(dir);
    expect(
      out.concerns.map((c) => [c.location.file, c.evidence.includes("modules/app/logging")]),
    ).toEqual([["modules/app/main.tf", true]]);
  });
});

describe("scanValidate — terraform init", () => {
  it("re-inits a root whose module calls changed since its last init, and only then", async () => {
    write("env/dev/main.tf", `${PROVIDER}\nresource "aws_s3_bucket" "data" {\n  bucket = "d"\n}\n`);
    await scanValidate(dir);
    await scanValidate(dir);
    expect(initsIn("env/dev")).toBe(1);

    write(
      "env/dev/main.tf",
      `${PROVIDER}\nmodule "data" {\n  source = "../../modules/s3"\n  name   = "d"\n}\n`,
    );
    await scanValidate(dir);
    expect(initsIn("env/dev")).toBe(2);

    // an edit that touches no module call or provider requirement reuses the init
    write(
      "env/dev/main.tf",
      `${PROVIDER}\nmodule "data" {\n  source = "../../modules/s3"\n  name   = "renamed"\n}\n`,
    );
    await scanValidate(dir);
    expect(initsIn("env/dev")).toBe(2);
  });
});

describe("scanValidate — an untrusted tree (a fork's pull request)", () => {
  it("runs neither init nor validate, and says validate was not run rather than passing", async () => {
    write("env/dev/main.tf", `${PROVIDER}\nresource "aws_s3_bucket" "data" {\n  bucket = "d"\n}\n`);
    write("env/prod/main.tf", PROVIDER);
    markTreeUntrusted("pull request #7 comes from a fork");

    const out = await scanValidate(dir);

    expect(calls.filter((c) => ["init", "validate"].includes(c.args[0] ?? ""))).toEqual([]);
    expect(out.ran).toBe(false);
    expect(out.skipped_reason).toMatch(/^not run:/);
    expect(out.skipped_reason).toContain("pull request #7 comes from a fork");
    // the validate tool fails closed on this count: an unvalidated root is unknown, not clean
    expect(out.unvalidated).toBeGreaterThanOrEqual(2);
    expect(out.concerns).toEqual([]);
  });

  it("validates a trusted tree exactly as before", async () => {
    write("env/dev/main.tf", PROVIDER);
    const out = await scanValidate(dir);
    expect(out.ran).toBe(true);
    expect(calls.some((c) => c.args[0] === "init")).toBe(true);
  });
});
