// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const EXAMPLES = [
  "examples/azure-pipelines/findings-gate.yml",
  "examples/gitlab-ci/findings-gate.gitlab-ci.yml",
];

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/**
 * The Azure Pipelines and GitLab CI examples install the CLI from npm at an exact version. A hand-edited pin
 * went stale (it named a release that did not exist), so release-please owns it: the line
 * carries its marker and the file is listed in `extra-files`, so every release PR moves the pin
 * to the version it publishes.
 */
describe.each(EXAMPLES)("%s version pin", (example) => {
  it("is updated by release-please", () => {
    const config = JSON.parse(read("release-please-config.json")) as {
      packages: Record<string, { "extra-files": string[] }>;
    };
    expect(config.packages["."]?.["extra-files"]).toContain(example);
    const line = read(example)
      .split("\n")
      .find((l) => l.includes("ARKWARDEN_VERSION:"));
    expect(line).toMatch(/"\d+\.\d+\.\d+"/);
    expect(line).toContain("x-release-please-version");
  });
});

/**
 * Without `--trust-tree`, terraform-validate is skipped and Terraform cannot be switched off, so
 * the gate exits 2 (inconclusive) on every pull request, clean or not.
 */
describe.each(EXAMPLES)("%s gate command", (example) => {
  it("trusts the tree", () => {
    const text = read(example);
    const start = text.indexOf("akw assess");
    expect(start).toBeGreaterThan(-1);
    expect(text.slice(start, text.indexOf("--report-to", start))).toContain("--trust-tree");
  });
});

/**
 * The opt-in plan and verdict, in the same split as the GitHub example remediate-advanced.yml:
 * only the plan job holds a cloud credential, it preflights before the credential exists and
 * hands on only the redacted bundle and its digest, and a credential-free verdict job judges the
 * bundle against the commit and the digest and posts through the host.
 */
describe("Azure Pipelines plan and verdict", () => {
  const text = read("examples/azure-pipelines/findings-gate.yml");
  const doc = parse(text) as {
    parameters: { name: string; default: unknown }[];
    stages: Record<string, unknown>[];
  };
  const optIn = doc.stages[1] as Record<string, Record<string, unknown>[]>;
  const [key] = Object.keys(optIn);
  const [plan, verdict] = optIn[key ?? ""] ?? [];
  const steps = (stage: Record<string, unknown> | undefined) =>
    (((stage?.jobs ?? []) as { steps: Record<string, unknown>[] }[])[0]?.steps ?? []).map((s) =>
      JSON.stringify(s),
    );

  it("is off unless the planVerdict parameter is turned on", () => {
    expect(doc.parameters).toContainEqual({ name: "planVerdict", type: "boolean", default: false });
    expect(key).toBe(`$${"{{"} if eq(parameters.planVerdict, true) }}`);
    expect(doc.stages[0]?.stage).toBe("findings_gate");
  });

  it("holds the credential in the plan stage only, for a pull request from this repository", () => {
    expect(plan?.stage).toBe("plan");
    expect(plan?.condition).toContain("eq(variables['System.PullRequest.IsFork'], 'False')");
    expect(text.match(/azureSubscription:/g)).toHaveLength(1);
    expect(steps(verdict).join("\n")).not.toMatch(/azureSubscription|AzureCLI|ARM_/);
  });

  it("checks out the pull request's head, preflights before the credential, then bundles", () => {
    const s = steps(plan);
    const preflight = s.findIndex((x) => x.includes("akw plan-preflight"));
    const credential = s.findIndex((x) => x.includes("azureSubscription"));
    expect(s[preflight]).toContain("System.PullRequest.SourceCommitId");
    expect(preflight).toBeGreaterThan(-1);
    expect(credential).toBeGreaterThan(preflight);
    expect(s[credential]).toContain("akw plan-bundle . --trust-tree");
    expect(s[credential]).not.toContain("npm");
    expect(s[credential]).toContain("bundle_sha256;isOutput=true");
  });

  it("judges against the head commit and the plan stage's digest, and posts through the seam", () => {
    const judge = steps(verdict).find((x) => x.includes("akw plan-verdict")) ?? "";
    expect(judge).toContain('--expect-sha \\"$(System.PullRequest.SourceCommitId)\\"');
    expect(judge).toContain('--expect-sha256 \\"$(BUNDLE_SHA256)\\"');
    expect(judge).toContain("--post --report-to azure-devops");
    expect(text).toContain("$[ stageDependencies.plan.plan.outputs['bundle.bundle_sha256'] ]");
  });
});

describe("GitLab CI findings gate", () => {
  const doc = parse(read("examples/gitlab-ci/findings-gate.gitlab-ci.yml")) as Record<
    string,
    Record<string, unknown>
  >;
  const gate = doc["arkwarden-findings-gate"] ?? {};
  const lines = (key: string) => (gate[key] as string[]).join("\n");

  // GitLab.com runs the job as root, and the sandbox refuses root: the scan would then skip
  // Terraform validation and Checkov and exit 2 on every merge request.
  it("runs the scan as the node user, with what the sandbox needs installed", () => {
    expect(lines("before_script")).toContain("sudo iproute2");
    expect(lines("before_script")).toContain('chown -R node:node "$CI_PROJECT_DIR"');
    const scan = lines("script")
      .split("\n")
      .find((line) => line.includes("akw assess"));
    expect(scan).toMatch(
      /^setpriv --reuid=node --regid=node --init-groups env HOME=\/home\/node akw assess /,
    );
  });
});

/**
 * Package installs run third-party code, and GitLab puts every CI/CD variable in every job's
 * environment. The api-scope token and the job token may reach `akw` and nothing that installs
 * or fetches, and Checkov's tree is installed by hash.
 */
describe("GitLab CI install steps", () => {
  const text = read("examples/gitlab-ci/findings-gate.gitlab-ci.yml");
  const doc = parse(text) as Record<string, Record<string, unknown>>;
  const gate = doc["arkwarden-findings-gate"] ?? {};
  const variables = gate.variables as Record<string, string>;
  const code = (job: Record<string, unknown>) =>
    (job.before_script as string[])
      .join("\n")
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));
  const TOKENS = ["ARKWARDEN_GITLAB_TOKEN", "CI_JOB_TOKEN"];
  const INSTALLERS = /\b(apt-get|curl|pip|npm)\b/;

  it.each([
    ["arkwarden-findings-gate", TOKENS],
    ["arkwarden-plan", [...TOKENS, "ARKWARDEN_AWS_TOKEN"]],
    ["arkwarden-plan-verdict", TOKENS],
  ])("%s runs no installer or download with the tokens in its environment", (name, dropped) => {
    const lines = code(doc[name as string] ?? {});
    const wrapper = lines.find((line) => /^\s*untokened\(\)/.test(line));
    const installs = lines.filter((line) => INSTALLERS.test(line) && line !== wrapper);
    expect(installs.length).toBeGreaterThan(0);
    for (const line of installs) {
      expect(/^\s*(untokened |env -u )/.test(line), line).toBe(true);
      const unset = line.startsWith("untokened ") ? wrapper : line;
      for (const t of dropped as string[]) expect(unset, line).toContain(`-u ${t}`);
    }
  });

  it("names the tokens nowhere else in the gate's install steps", () => {
    const lines = code(gate);
    const wrapper = lines.find((line) => /^\s*untokened\(\)/.test(line));
    for (const line of lines.filter((l) => l !== wrapper)) {
      for (const t of TOKENS) expect(line, line).not.toContain(t);
    }
  });

  it("installs checkov and its whole tree from a requirements file checked by SHA-256, with hashes required", () => {
    const lines = code(gate);
    const pip = lines.find((line) => line.includes("pip install"));
    expect(pip).toContain("--require-hashes");
    expect(pip).toContain("--no-deps");
    expect(pip).toContain("--only-binary :all:");
    expect(pip).toContain("-r checkov-requirements.txt");
    expect(pip).not.toMatch(/checkov==|asteval==/);
    const download = lines.findIndex((line) => line.includes("CHECKOV_REQUIREMENTS_URL"));
    const verify = lines.findIndex((line) => line.includes("CHECKOV_REQUIREMENTS_SHA256"));
    expect(download).toBeGreaterThan(-1);
    expect(verify).toBeGreaterThan(download);
    expect(lines.findIndex((line) => line.includes("pip install"))).toBeGreaterThan(verify);
    expect(variables.CHECKOV_REQUIREMENTS_URL).toMatch(
      /^https:\/\/raw\.githubusercontent\.com\/arkwarden-io\/arkwarden-refactor\/[0-9a-f]{40,64}\/docker\/checkov-requirements\.txt$/,
    );
  });

  it("pins the digest of the requirements file in this repository, and its checkov version", () => {
    const file = readFileSync(new URL("../docker/checkov-requirements.txt", import.meta.url));
    expect(
      variables.CHECKOV_REQUIREMENTS_SHA256,
      "docker/checkov-requirements.txt changed: update CHECKOV_REQUIREMENTS_SHA256 and the commit in CHECKOV_REQUIREMENTS_URL in the GitLab template",
    ).toBe(createHash("sha256").update(file).digest("hex"));
    expect(file.toString("utf8")).toContain(`\ncheckov==${variables.CHECKOV_VERSION} \\\n`);
  });

  // The hashes were built for Python 3.13 (see the header of docker/checkov-requirements.txt):
  // numpy 2.5 and others have no wheel for Debian 12's 3.11.
  it("runs the gate on an image with Python 3.13", () => {
    expect(gate.image).toBe("node:24-trixie");
  });
});

describe("GitLab CI plan and verdict", () => {
  const text = read("examples/gitlab-ci/findings-gate.gitlab-ci.yml");
  const doc = parse(text) as Record<string, Record<string, unknown>>;
  const plan = doc["arkwarden-plan"] ?? {};
  const verdict = doc["arkwarden-plan-verdict"] ?? {};
  const script = (job: Record<string, unknown>) => (job.script as string[]).join("\n");
  const OPT_IN = '$ARKWARDEN_PLAN_VERDICT == "true"';

  it("is off unless ARKWARDEN_PLAN_VERDICT is true, and only for a merge request from this project", () => {
    for (const job of [plan, verdict]) {
      const rules = job.rules as { if: string }[];
      expect(rules).toHaveLength(1);
      expect(rules[0]?.if).toContain(OPT_IN);
      expect(rules[0]?.if).toContain("$CI_MERGE_REQUEST_SOURCE_PROJECT_ID == $CI_PROJECT_ID");
    }
  });

  it("gives the ID token to the manual plan job only, behind the protected environment", () => {
    expect(Object.keys(plan.id_tokens as object)).toEqual(["ARKWARDEN_AWS_TOKEN"]);
    expect(verdict.id_tokens).toBeUndefined();
    expect(doc["arkwarden-findings-gate"]?.id_tokens).toBeUndefined();
    expect((plan.rules as { when: string }[])[0]?.when).toBe("manual");
    expect((plan.environment as { name: string }).name).toBe("arkwarden-plan");
  });

  it("preflights before it bundles, keeps npm away from the token and hands on only the bundle", () => {
    const s = script(plan);
    expect(s.indexOf("akw plan-preflight")).toBeGreaterThan(-1);
    expect(s.indexOf("akw plan-bundle . --trust-tree")).toBeGreaterThan(
      s.indexOf("akw plan-preflight"),
    );
    expect(s).not.toContain("npm");
    expect((plan.before_script as string[]).join("\n")).toContain("untokened npm install");
    expect(plan.artifacts).toMatchObject({
      paths: ["arkwarden-plan-bundle.json"],
      reports: { dotenv: "arkwarden-plan.env" },
    });
  });

  // plan-bundle runs `terraform init` and `plan` in the sandbox, which refuses root, as the gate's
  // `validate` does: as root nothing is planned and the job fails.
  it("runs plan-preflight and plan-bundle as the node user, who can read the token file", () => {
    const before = (plan.before_script as string[]).join("\n");
    expect(before).toContain("sudo iproute2");
    expect(before).toContain("/etc/sudoers.d/arkwarden");
    expect(before).toContain('chown -R node:node "$CI_PROJECT_DIR"');
    const s = script(plan);
    const akw = s.split("\n").filter((line) => /\bakw plan-/.test(line));
    expect(akw).toHaveLength(2);
    for (const line of akw) {
      expect(line.trim()).toMatch(
        /^setpriv --reuid=node --regid=node --init-groups env HOME=\/home\/node akw plan-(preflight|bundle) /,
      );
    }
    expect(s).toContain('chown node:node "$AWS_WEB_IDENTITY_TOKEN_FILE"');
    expect(s.indexOf('chown node:node "$AWS_WEB_IDENTITY_TOKEN_FILE"')).toBeLessThan(
      s.indexOf("akw plan-bundle"),
    );
  });

  it("judges against the head commit and the plan job's digest, posts through the seam and fails on a fail", () => {
    const s = script(verdict);
    expect(s).toContain('--expect-sha "$CI_COMMIT_SHA"');
    expect(s).toContain('--expect-sha256 "$bundle_sha256"');
    expect(s).toContain("--post --report-to gitlab --exit-code");
    expect(verdict.needs).toEqual([{ job: "arkwarden-plan", artifacts: true }]);
  });

  it("moves every version pin with the release", () => {
    for (const line of text.split("\n").filter((l) => l.includes("ARKWARDEN_VERSION:"))) {
      expect(line).toContain("x-release-please-version");
    }
  });
});
