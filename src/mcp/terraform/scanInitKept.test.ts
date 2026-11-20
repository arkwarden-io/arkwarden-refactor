import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// terraform is stubbed; what is observed is how often a root is initialised
// across tools that each take their init output back out of the checkout.
const state = vi.hoisted(() => ({ inits: [] as string[], failing: new Set<string>() }));

vi.mock("#app/mcp/terraform/subprocess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/subprocess")>();
  return {
    ...actual,
    runTfAsync: async (args: string[], cwd: string) => {
      if (args[0] !== "init") return { status: 0, stdout: "{}", stderr: "", missing: false };
      state.inits.push(cwd);
      mkdirSync(join(cwd, ".terraform/modules"), { recursive: true });
      writeFileSync(join(cwd, ".terraform/modules/modules.json"), '{"Modules":[]}');
      writeFileSync(join(cwd, ".terraform.lock.hcl"), "# written by init\n");
      if (state.failing.has(cwd)) {
        return { status: 1, stdout: "", stderr: "Error: boom", missing: false };
      }
      return { status: 0, stdout: "", stderr: "", missing: false };
    },
  };
});

const { initFailures, resetTerraformInitCache, scanValidate } = await import(
  "#app/mcp/terraform/scanners"
);
const { initArtefacts, removeNewInitArtefacts } = await import("#app/mcp/terraform/initArtefacts");
const { resetTreeTrust } = await import("#app/mcp/terraform/treeTrust");

const provider = `terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}

provider "aws" {}
`;

let dir: string;
let root: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
const write = (rel: string, text: string) => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};

const initsOfA = () => state.inits.filter((i) => i === root);

/** One tool call: scan, then take the init output back out of the checkout. */
async function tool(): Promise<void> {
  const before = initArtefacts(dir);
  await scanValidate(dir);
  removeNewInitArtefacts(dir, before, "test");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "iw-init-kept-"));
  root = join(dir, "env/a");
  state.inits.length = 0;
  state.failing.clear();
  resetTerraformInitCache();
  git("init", "-q");
  // two roots, so the repository is not one root at its top
  write("env/a/main.tf", provider);
  write("env/b/main.tf", provider);
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
});

afterEach(() => {
  resetTerraformInitCache();
  rmSync(dir, { recursive: true, force: true });
  resetTreeTrust();
});

describe("init state kept between tools", () => {
  it("inits a root once across tools, and leaves the checkout clean after each", async () => {
    await tool();
    expect(git("status", "--porcelain", "--untracked-files=all")).toBe("");
    await tool();
    await tool();

    expect(initsOfA()).toHaveLength(1);
    expect(git("status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  it("puts the init output back for the scan, lock file included", async () => {
    await tool();
    expect(existsSync(join(root, ".terraform"))).toBe(false);

    const before = initArtefacts(dir);
    await scanValidate(dir);
    expect(readFileSync(join(root, ".terraform/modules/modules.json"), "utf8")).toBe(
      '{"Modules":[]}',
    );
    expect(readFileSync(join(root, ".terraform.lock.hcl"), "utf8")).toBe("# written by init\n");
    removeNewInitArtefacts(dir, before, "test");
    expect(initsOfA()).toHaveLength(1);
  });

  it("inits again when a module call is added", async () => {
    await tool();
    write("env/a/main.tf", `${provider}\nmodule "net" {\n  source = "./net"\n}\n`);
    write("env/a/net/main.tf", 'resource "null_resource" "x" {}\n');
    await tool();

    expect(initsOfA()).toHaveLength(2);
  });

  it("inits again when the lock file was edited since", async () => {
    await tool();
    write("env/a/.terraform.lock.hcl", "# the agent bumped the provider\n");
    await tool();

    expect(initsOfA()).toHaveLength(2);
  });

  it("keeps a failed init's explanation, and does not retry it", async () => {
    state.failing.add(root);
    await tool();
    await tool();

    expect(initsOfA()).toHaveLength(1);
    expect(initFailures(dir).map((f) => f.root)).toEqual(["env/a"]);
  });

  it("inits every root again after a reset", async () => {
    await tool();
    resetTerraformInitCache();
    await tool();

    expect(initsOfA()).toHaveLength(2);
  });
});
