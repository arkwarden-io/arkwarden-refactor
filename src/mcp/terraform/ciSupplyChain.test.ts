import { describe, expect, it } from "vitest";
import {
  scanAutoMergedProviderUpdates,
  scanCiInitUpgrade,
  type TextFile,
} from "#app/mcp/terraform/ciSupplyChain";

const t = (path: string, text: string): TextFile => ({ path, text });
const wf = (run: string) =>
  t(
    ".github/workflows/plan.yml",
    `name: plan\non: pull_request\njobs:\n  plan:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: ${run}\n`,
  );

describe("scanCiInitUpgrade is bounded", () => {
  // each input is a shape that makes a nested-quantifier regex or a re-tested accumulator
  // quadratic; the scan must stay linear on all of them and still find a real hit afterwards
  const hit = "\n  - run: terraform init -upgrade\n";
  it.each([
    [
      "thousands of backslash-continued lines",
      `- run: |\n${"  terraform init \\\n".repeat(20_000)}  -input=false`,
    ],
    ["one enormous line of repeated init words", `- run: ${"terraform init ".repeat(60_000)}`],
    ["a very long run of spaces after the binary", `- run: terraform${" ".repeat(400_000)}init`],
    ["a long line with no separators and no init", `- run: terraform ${"-x ".repeat(150_000)}`],
    ["a huge TF_CLI_ARGS value", `TF_CLI_ARGS_init: "${"-a ".repeat(150_000)}"`],
  ])("%s", (_name, body) => {
    const started = performance.now();
    const out = scanCiInitUpgrade([t(".github/workflows/x.yml", body + hit)]);
    expect(performance.now() - started).toBeLessThan(1000);
    // the genuine command on the last line is still found
    expect(out.some((c) => c.evidence.includes("-upgrade"))).toBe(true);
  });

  it("joins at most 64 continuation lines and examines at most 8 KiB of one line", () => {
    const manyLines = `terraform init \\\n${"  -x \\\n".repeat(100)}  -upgrade\n`;
    expect(scanCiInitUpgrade([t("a.yml", manyLines)])).toHaveLength(0);
    const longLine = `terraform init ${"-x ".repeat(5000)} -upgrade`;
    expect(scanCiInitUpgrade([t("a.yml", longLine)])).toHaveLength(0);
    expect(
      scanCiInitUpgrade([t("a.yml", `terraform init ${"-x ".repeat(100)} -upgrade`)]),
    ).toHaveLength(1);
  });
});

describe("scanCiInitUpgrade", () => {
  it.each([
    ["terraform init -upgrade", 1],
    ["tofu init -upgrade", 1],
    ["terragrunt init -upgrade", 1],
    ["terraform init -input=false -upgrade", 1],
    ["terraform -chdir=infra init -upgrade", 1],
    ["terraform init -upgrade=true", 1],
    ["terraform init --upgrade", 1],
    ["cd infra && terraform init -upgrade && terraform plan", 1],
    ["terraform init", 0],
    ["terraform init -upgrade=false", 0],
    ["terraform init -backend-config=prod.hcl", 0],
    ["terraform plan -upgrade", 0],
    ["terraform providers lock -platform=linux_amd64", 0],
    ["echo upgrade the init docs", 0],
    ["terraform init  # -upgrade is not used here", 0],
  ])("%s -> %i finding(s)", (cmd, expected) => {
    expect(scanCiInitUpgrade([wf(cmd)])).toHaveLength(expected);
  });

  it("sees a command continued over several lines and reports the line it starts on", () => {
    const file = t(
      ".gitlab-ci.yml",
      `plan:\n  script:\n    - |\n      terraform init \\\n        -input=false \\\n        -upgrade\n`,
    );
    const out = scanCiInitUpgrade([file]);
    expect(out).toHaveLength(1);
    expect(out[0]?.location).toEqual({ file: ".gitlab-ci.yml", line: 4 });
  });

  it("sees the environment form", () => {
    expect(
      scanCiInitUpgrade([
        t(".github/workflows/a.yml", `env:\n  TF_CLI_ARGS_init: "-input=false -upgrade"\n`),
      ]),
    ).toHaveLength(1);
    expect(
      scanCiInitUpgrade([t(".github/workflows/a.yml", `env:\n  TF_CLI_ARGS_plan: "-upgrade"\n`)]),
    ).toHaveLength(0);
  });

  it("skips a commented-out command", () => {
    expect(scanCiInitUpgrade([wf("echo hi")]).length).toBe(0);
    expect(
      scanCiInitUpgrade([
        t(
          "azure-pipelines.yml",
          `steps:\n  # - script: terraform init -upgrade\n  - script: terraform init\n`,
        ),
      ]),
    ).toHaveLength(0);
  });

  it("is review-required, names the file and cites the incident", () => {
    const [c] = scanCiInitUpgrade([wf("terraform init -upgrade")]);
    expect(c).toMatchObject({
      rule_id: "arkwarden:ci-init-upgrade",
      severity: "medium",
      category: "security",
      location: { file: ".github/workflows/plan.yml", line: 8 },
    });
    expect(c?.evidence).toMatch(/lock file/);
    expect(c?.remediation_hint).toMatch(/pull request/);
    expect(c?.remediation_hint).toMatch(/aikido\.dev/);
    expect(c?.remediation_hint).toMatch(/stepsecurity\.io/);
  });
});

const dependabot = (eco: string, extra = "") =>
  t(
    ".github/dependabot.yml",
    `version: 2\nupdates:\n  - package-ecosystem: "${eco}"\n    directory: "/"\n    schedule:\n      interval: weekly\n${extra}`,
  );
const automergeWf = (extra = "") =>
  t(
    ".github/workflows/dependabot-automerge.yml",
    `name: auto\non: pull_request\njobs:\n  merge:\n    if: github.actor == 'dependabot[bot]'\n    runs-on: ubuntu-latest\n    steps:\n      - id: meta\n        uses: dependabot/fetch-metadata@v2\n      - run: gh pr merge --auto --squash "$PR"\n${extra}`,
  );

describe("scanAutoMergedProviderUpdates — Dependabot", () => {
  it.each([
    {
      name: "an auto-merge workflow while Dependabot covers terraform",
      updater: [dependabot("terraform")],
      ci: [automergeWf()],
      expected: 1,
    },
    {
      name: "opentofu ecosystem counts too",
      updater: [dependabot("opentofu")],
      ci: [automergeWf()],
      expected: 1,
    },
    {
      name: "Dependabot only covers npm",
      updater: [dependabot("npm")],
      ci: [automergeWf()],
      expected: 0,
    },
    {
      name: "terraform covered but nothing auto-merges",
      updater: [dependabot("terraform")],
      ci: [t(".github/workflows/ci.yml", "name: ci\non: push\njobs: {}\n")],
      expected: 0,
    },
    {
      name: "a cooldown of seven days waits out a hostile release",
      updater: [dependabot("terraform", "    cooldown:\n      default-days: 7\n")],
      ci: [automergeWf()],
      expected: 0,
    },
    {
      name: "a cooldown of two days is not enough",
      updater: [dependabot("terraform", "    cooldown:\n      default-days: 2\n")],
      ci: [automergeWf()],
      expected: 1,
    },
    {
      name: "a workflow scoped by package-ecosystem is not judged",
      updater: [dependabot("terraform")],
      ci: [
        t(
          ".github/workflows/a.yml",
          `jobs:\n  m:\n    if: steps.meta.outputs.package-ecosystem == 'npm_and_yarn' && github.actor == 'dependabot[bot]'\n    steps:\n      - run: gh pr merge --auto "$PR"\n`,
        ),
      ],
      expected: 0,
    },
    {
      name: "gh pr merge in a workflow with no Dependabot in it",
      updater: [dependabot("terraform")],
      ci: [
        t(
          ".github/workflows/release.yml",
          "jobs:\n  r:\n    steps:\n      - run: gh pr merge --squash 12\n",
        ),
      ],
      expected: 0,
    },
    {
      name: "a commented-out merge",
      updater: [dependabot("terraform")],
      ci: [t(".github/workflows/a.yml", "# dependabot\n# gh pr merge --auto\njobs: {}\n")],
      expected: 0,
    },
  ])("$name", ({ updater, ci, expected }) => {
    expect(scanAutoMergedProviderUpdates({ updater, ci })).toHaveLength(expected);
  });

  it("anchors on the merge command and says what is merged", () => {
    const [c] = scanAutoMergedProviderUpdates({
      updater: [dependabot("terraform")],
      ci: [automergeWf()],
    });
    expect(c).toMatchObject({
      rule_id: "arkwarden:auto-merged-provider-updates",
      severity: "medium",
      location: { file: ".github/workflows/dependabot-automerge.yml", line: 10 },
    });
    expect(c?.evidence).toMatch(/Dependabot/);
    expect(c?.remediation_hint).toMatch(/cooldown/);
    expect(c?.remediation_hint).toMatch(/aikido\.dev/);
  });

  it("does not throw on a malformed dependabot file", () => {
    expect(
      scanAutoMergedProviderUpdates({
        updater: [t(".github/dependabot.yml", "updates: [unclosed")],
        ci: [automergeWf()],
      }),
    ).toEqual([]);
  });
});

const renovate = (cfg: unknown, path = "renovate.json") => t(path, JSON.stringify(cfg, null, 2));

describe("scanAutoMergedProviderUpdates — Renovate", () => {
  it.each([
    { name: "automerge for everything", cfg: { automerge: true }, expected: 1 },
    { name: "automerge off", cfg: { automerge: false }, expected: 0 },
    { name: "nothing set", cfg: { extends: ["config:recommended"] }, expected: 0 },
    {
      name: "a rule for the terraform manager",
      cfg: { packageRules: [{ matchManagers: ["terraform"], automerge: true }] },
      expected: 1,
    },
    {
      name: "a rule for terraform-provider datasource",
      cfg: { packageRules: [{ matchDatasources: ["terraform-provider"], automerge: true }] },
      expected: 1,
    },
    {
      name: "a rule for hashicorp package names",
      cfg: {
        packageRules: [
          { matchPackageNames: ["hashicorp/aws", "hashicorp/azurerm"], automerge: true },
        ],
      },
      expected: 1,
    },
    {
      name: "patch updates only, every manager",
      cfg: { packageRules: [{ matchUpdateTypes: ["patch"], automerge: true }] },
      expected: 1,
    },
    {
      name: "a rule for npm only",
      cfg: { packageRules: [{ matchManagers: ["npm"], automerge: true }] },
      expected: 0,
    },
    {
      name: "a rule for dev dependencies only",
      cfg: { packageRules: [{ matchDepTypes: ["devDependencies"], automerge: true }] },
      expected: 0,
    },
    {
      name: "a rule for docker images",
      cfg: { packageRules: [{ matchDatasources: ["docker"], automerge: true }] },
      expected: 0,
    },
    {
      name: "global automerge switched back off for terraform",
      cfg: { automerge: true, packageRules: [{ matchManagers: ["terraform"], automerge: false }] },
      expected: 0,
    },
    {
      name: "a seven day minimum release age",
      cfg: { automerge: true, minimumReleaseAge: "7 days" },
      expected: 0,
    },
    {
      name: "a one day minimum release age",
      cfg: { automerge: true, minimumReleaseAge: "1 day" },
      expected: 1,
    },
    {
      name: "a three week minimum release age on the terraform rule",
      cfg: {
        packageRules: [
          { matchManagers: ["terraform"], automerge: true, minimumReleaseAge: "3 weeks" },
        ],
      },
      expected: 0,
    },
    {
      name: "terraform managers not enabled",
      cfg: { automerge: true, enabledManagers: ["npm"] },
      expected: 0,
    },
    {
      name: "a disabled rule",
      cfg: { packageRules: [{ matchManagers: ["terraform"], automerge: true, enabled: false }] },
      expected: 0,
    },
  ])("$name", ({ cfg, expected }) => {
    expect(scanAutoMergedProviderUpdates({ updater: [renovate(cfg)], ci: [] })).toHaveLength(
      expected,
    );
  });

  it("reads json5 with comments and trailing commas, and the .github location", () => {
    const text = `{\n  // keep tidy\n  "automerge": true, /* all */\n  "extends": ["config:recommended",],\n}\n`;
    const out = scanAutoMergedProviderUpdates({
      updater: [t(".github/renovate.json5", text)],
      ci: [],
    });
    expect(out).toHaveLength(1);
    expect(out[0]?.location).toEqual({ file: ".github/renovate.json5", line: 3 });
    expect(out[0]?.evidence).toMatch(/Renovate/);
    expect(out[0]?.remediation_hint).toMatch(/minimumReleaseAge/);
  });

  it("does not throw on an unparseable config", () => {
    expect(
      scanAutoMergedProviderUpdates({ updater: [t("renovate.json", "{ nope")], ci: [] }),
    ).toEqual([]);
  });
});
