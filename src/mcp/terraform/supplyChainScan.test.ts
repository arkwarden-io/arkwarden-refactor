import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("#app/mcp/providerSchema", () => ({ loadProvidersSchema: () => null }));

const { scanNative } = await import("#app/mcp/terraform/nativeScan");
const { lastCommitDate, readSupplyChainInputs } = await import(
  "#app/mcp/terraform/supplyChainInputs"
);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "arkwarden-supply-"));
  dirs.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  return dir;
}

const MAIN = `terraform {
  required_version = "~> 1.9"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}
provider "aws" {}
`;

const lock = (version: string, hashes: string[]) =>
  `provider "registry.terraform.io/hashicorp/aws" {\n  version     = "${version}"\n  constraints = "~> 6.0"\n  hashes = [\n${hashes.map((h) => `    "${h}",`).join("\n")}\n  ]\n}\n`;

const ruleIds = (cwd: string) =>
  scanNative(cwd)
    .concerns.map((c) => c.rule_id)
    .filter((id) => /provider-version-range|lock-file|ci-init-upgrade|auto-merged/.test(id))
    .sort();

describe("supply-chain rules through scanNative", () => {
  it.each([
    {
      name: "a root with a healthy lock file and a plain CI init is clean",
      files: {
        "infra/main.tf": MAIN,
        "infra/.terraform.lock.hcl": lock("6.75.0", ["h1:a=", "zh:b=", "zh:c="]),
        ".github/workflows/plan.yml":
          "jobs:\n  p:\n    steps:\n      - run: terraform init -lockfile=readonly\n",
      },
      expected: [],
    },
    {
      name: "no lock file: the range and the missing file are both reported",
      files: { "infra/main.tf": MAIN },
      expected: ["arkwarden:missing-provider-lock-file", "arkwarden:provider-version-range"],
    },
    {
      name: "init -upgrade in a workflow",
      files: {
        "infra/main.tf": MAIN,
        "infra/.terraform.lock.hcl": lock("6.75.0", ["h1:a=", "zh:b=", "zh:c="]),
        ".github/workflows/plan.yml": "jobs:\n  p:\n    steps:\n      - run: tofu init -upgrade\n",
      },
      expected: ["arkwarden:ci-init-upgrade"],
    },
    {
      name: "Renovate auto-merging with no wait",
      files: {
        "infra/main.tf": MAIN,
        "infra/.terraform.lock.hcl": lock("6.75.0", ["h1:a=", "zh:b=", "zh:c="]),
        "renovate.json": '{ "extends": ["config:recommended"], "automerge": true }',
      },
      expected: ["arkwarden:auto-merged-provider-updates"],
    },
    {
      name: "a lock entry newer than the last pre-breach release",
      files: {
        "infra/main.tf": MAIN,
        "infra/.terraform.lock.hcl": lock("6.76.0", ["h1:a=", "zh:b=", "zh:c="]),
      },
      expected: ["arkwarden:lock-file-post-breach-release"],
    },
    {
      name: "a lock file for another root does not satisfy this one, and a look-alike file is ignored",
      files: {
        "infra/main.tf": MAIN,
        "other/.terraform.lock.hcl": lock("6.75.0", ["h1:a=", "zh:b=", "zh:c="]),
        "infra/notes.terraform.lock.hcl": lock("6.76.0", ["h1:a="]),
      },
      expected: ["arkwarden:missing-provider-lock-file", "arkwarden:provider-version-range"],
    },
    {
      name: "a single-platform lock file",
      files: { "infra/main.tf": MAIN, "infra/.terraform.lock.hcl": lock("6.75.0", ["h1:a="]) },
      expected: ["arkwarden:single-platform-lock-file"],
    },
  ])("$name", ({ files, expected }) => {
    expect(ruleIds(repo(files))).toEqual(expected);
  });

  it("reads the pipeline and bot files from their fixed places", () => {
    const cwd = repo({
      ".github/workflows/a.yml": "name: a\n",
      ".github/workflows/readme.md": "not yaml\n",
      ".gitlab-ci.yml": "stages: []\n",
      ".github/dependabot.yml": "version: 2\n",
      ".github/renovate.json5": "{}\n",
      "infra/.terraform.lock.hcl": "",
    });
    const inputs = readSupplyChainInputs(cwd);
    expect(inputs.ci.map((f) => f.path).sort()).toEqual([
      ".github/workflows/a.yml",
      ".gitlab-ci.yml",
    ]);
    expect(inputs.updater.map((f) => f.path).sort()).toEqual([
      ".github/dependabot.yml",
      ".github/renovate.json5",
    ]);
    expect([...inputs.lockFiles.keys()]).toEqual(["infra/.terraform.lock.hcl"]);
    expect(inputs.lockWalkTruncated).toBe(false);
  });

  describe("the advisory dated by git", () => {
    const random = `provider "registry.terraform.io/hashicorp/random" {\n  version = "3.8.1"\n  hashes = ["h1:a=", "h1:b="]\n}\n`;
    function committed(date: string): string {
      const cwd = repo({ "infra/main.tf": MAIN, "infra/.terraform.lock.hcl": random });
      const env = {
        ...process.env,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      };
      const git = (...args: string[]) => execFileSync("git", args, { cwd, env, stdio: "pipe" });
      git("init", "-q");
      git("add", "-A");
      git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "x");
      return cwd;
    }

    it("reports a lock file last committed after the breach", () => {
      const cwd = committed("2026-12-09T10:00:00+00:00");
      expect(lastCommitDate(cwd, "infra/.terraform.lock.hcl")).toMatch(/^2026-12-09T10:00:00/);
      expect(ruleIds(cwd)).toContain("arkwarden:lock-file-changed-after-breach");
    });

    it("is silent for one committed before it", () => {
      const cwd = committed("2026-11-20T10:00:00+00:00");
      expect(ruleIds(cwd)).not.toContain("arkwarden:lock-file-changed-after-breach");
    });

    it("has no date outside a repository", () => {
      const cwd = repo({ "infra/main.tf": MAIN, "infra/.terraform.lock.hcl": random });
      expect(lastCommitDate(cwd, "infra/.terraform.lock.hcl")).toBeNull();
      expect(ruleIds(cwd)).not.toContain("arkwarden:lock-file-changed-after-breach");
    });
  });
});
