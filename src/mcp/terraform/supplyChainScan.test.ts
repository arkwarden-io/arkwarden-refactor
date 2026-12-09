import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

  describe("the pipeline-file byte budget", () => {
    // 17 files of ~500 KB pass the 8 MiB budget on the 17th; none is over the per-file limit
    const filler = (n: number) => `name: f${n}\n# ${"x".repeat(499_900)}\n`;
    const workflows = (extra: Record<string, string> = {}) => {
      const files: Record<string, string> = { "infra/main.tf": MAIN, ...extra };
      for (let n = 0; n < 17; n++)
        files[`.github/workflows/a${String(n).padStart(2, "0")}.yml`] = filler(n);
      return files;
    };

    it("skips what does not fit, says so, and never counts the silence as a pass", () => {
      const cwd = repo(workflows({ ".github/workflows/zz.yml": "run: terraform init -upgrade\n" }));
      const inputs = readSupplyChainInputs(cwd);
      expect(inputs.ciTruncated).toBe(true);
      expect(inputs.ciSkipped.length).toBeGreaterThan(0);
      const out = scanNative(cwd);
      expect(out.partial?.map((g) => g.check)).toContain("arkwarden:ci-init-upgrade");
      expect(out.partial?.find((g) => g.check === "arkwarden:ci-init-upgrade")?.reason).toMatch(
        /\.github\/workflows\//,
      );
    });

    it("a file over the per-file limit is also reported, not dropped silently", () => {
      const cwd = repo({
        "infra/main.tf": MAIN,
        ".github/workflows/huge.yml": `# ${"x".repeat(600_000)}\nrun: terraform init -upgrade\n`,
      });
      const inputs = readSupplyChainInputs(cwd);
      expect(inputs.ciSkipped).toEqual([".github/workflows/huge.yml"]);
      expect(scanNative(cwd).partial?.map((g) => g.check)).toContain("arkwarden:ci-init-upgrade");
    });

    it("a pipeline file that cannot be read is reported as skipped, not ignored", () => {
      const cwd = repo({
        "infra/main.tf": MAIN,
        ".github/workflows/locked.yml": "run: terraform init -upgrade\n",
        ".gitlab-ci.yml": "run: terraform init -upgrade\n",
      });
      chmodSync(join(cwd, ".github/workflows/locked.yml"), 0o000);
      chmodSync(join(cwd, ".gitlab-ci.yml"), 0o000);
      const inputs = readSupplyChainInputs(cwd);
      expect([...inputs.ciSkipped].sort()).toEqual([
        ".github/workflows/locked.yml",
        ".gitlab-ci.yml",
      ]);
      expect(inputs.ciTruncated).toBe(true);
      expect(scanNative(cwd).partial?.map((g) => g.check)).toContain("arkwarden:ci-init-upgrade");
    });

    it("an empty pipeline file and an absent fixed-name one are not gaps", () => {
      const cwd = repo({ "infra/main.tf": MAIN, ".github/workflows/empty.yml": "" });
      const inputs = readSupplyChainInputs(cwd);
      expect(inputs.ciSkipped).toEqual([]);
      expect(inputs.ci.map((f) => f.path)).toEqual([".github/workflows/empty.yml"]);
    });

    it("has no gap when every pipeline file was read", () => {
      const cwd = repo({ "infra/main.tf": MAIN, ".github/workflows/a.yml": "name: a\n" });
      expect(readSupplyChainInputs(cwd).ciTruncated).toBe(false);
      expect(scanNative(cwd).partial?.map((g) => g.check) ?? []).not.toContain(
        "arkwarden:ci-init-upgrade",
      );
    });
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
