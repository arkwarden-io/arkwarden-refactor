import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyScannerAvailability,
  checkovFrameworksFor,
  checkovTypeToLanguage,
  classifyByContent,
  classifyByPath,
  detectIacLanguages,
  inLanguageScope,
  languageOfConcern,
  resolveLanguageScope,
  trivyTypeToLanguage,
} from "#app/mcp/terraform/iacLanguages";

function workspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-iac-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

describe("classifyByPath", () => {
  it("classifies Terraform + OpenTofu by extension", () => {
    expect(classifyByPath("main.tf")).toBe("terraform");
    expect(classifyByPath("envs/prod.tfvars")).toBe("terraform");
    expect(classifyByPath("cdk.tf.json")).toBe("terraform");
    expect(classifyByPath("main.tofu")).toBe("terraform");
    expect(classifyByPath("main.tofu.json")).toBe("terraform");
  });

  it("classifies Dockerfiles by basename (incl. Containerfile + suffix forms)", () => {
    expect(classifyByPath("Dockerfile")).toBe("dockerfile");
    expect(classifyByPath("app/Containerfile")).toBe("dockerfile");
    expect(classifyByPath("Dockerfile.prod")).toBe("dockerfile");
    expect(classifyByPath("build.dockerfile")).toBe("dockerfile");
  });

  it("classifies unambiguous IaC by well-known filenames", () => {
    expect(classifyByPath("charts/app/Chart.yaml")).toBe("helm");
    expect(classifyByPath("overlays/kustomization.yaml")).toBe("kustomize");
    expect(classifyByPath("serverless.yml")).toBe("serverless");
    expect(classifyByPath("infra/main.bicep")).toBe("bicep");
    expect(classifyByPath("Pulumi.yaml")).toBe("pulumi");
    expect(classifyByPath("Pulumi.dev.yaml")).toBe("pulumi");
    // CDK synth output is CloudFormation regardless of dir.
    expect(classifyByPath("cdk.out/AppStack.template.json")).toBe("cloudformation");
  });

  it("defers ambiguous yaml/json to content sniffing", () => {
    expect(classifyByPath("k8s/deployment.yaml")).toBe("needs-content");
    expect(classifyByPath("template.json")).toBe("needs-content");
  });

  it("returns null for non-IaC files", () => {
    expect(classifyByPath("README.md")).toBeNull();
    expect(classifyByPath("src/index.ts")).toBeNull();
  });
});

describe("classifyByContent", () => {
  it("detects CloudFormation (yaml + json)", () => {
    expect(
      classifyByContent("t.yaml", "AWSTemplateFormatVersion: '2010-09-09'\nResources:\n"),
    ).toBe("cloudformation");
    expect(
      classifyByContent("t.json", '{"AWSTemplateFormatVersion":"2010-09-09","Resources":{}}'),
    ).toBe("cloudformation");
  });

  it("detects Kubernetes by apiVersion + kind", () => {
    expect(classifyByContent("d.yaml", "apiVersion: apps/v1\nkind: Deployment\n")).toBe(
      "kubernetes",
    );
  });

  it("detects ARM by the deploymentTemplate schema", () => {
    const arm = `{"$schema":"https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#","resources":[]}`;
    expect(classifyByContent("azuredeploy.json", arm)).toBe("arm");
  });

  it("does NOT classify a Go-templated Helm chart template as Kubernetes", () => {
    // a Helm template carries apiVersion/kind but is un-rendered (`{{ }}`) — the
    // helm framework renders it; sniffing it as k8s would double-count the chart.
    const tmpl = "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ .Release.Name }}\n";
    expect(classifyByContent("charts/app/templates/deploy.yaml", tmpl)).toBeNull();
  });

  it("does NOT classify a GitHub Actions workflow as Kubernetes/CFN", () => {
    const wf = "name: ci\non:\n  push:\njobs:\n  build:\n    runs-on: ubuntu-latest\n";
    expect(classifyByContent(".github/workflows/ci.yml", wf)).toBeNull();
  });

  it("detects ARM subscription/managementGroup deployment schema variants", () => {
    const sub = `{"$schema":"https://schema.management.azure.com/schemas/2019-08-01/subscriptionDeploymentTemplate.json#","resources":[]}`;
    const mg = `{"$schema":"https://schema.management.azure.com/schemas/2019-08-01/managementGroupDeploymentTemplate.json#","resources":[]}`;
    expect(classifyByContent("sub.json", sub)).toBe("arm");
    expect(classifyByContent("mg.json", mg)).toBe("arm");
  });

  it("returns null for plain yaml/json with no IaC markers", () => {
    expect(classifyByContent("config.yaml", "name: app\nport: 8080\n")).toBeNull();
    expect(classifyByContent("package.json", '{"name":"x","version":"1.0.0"}')).toBeNull();
  });
});

describe("detectIacLanguages", () => {
  it("detects a mixed-language tree and counts files", () => {
    const dir = workspace({
      "main.tf": 'resource "aws_s3_bucket" "b" {}',
      Dockerfile: "FROM alpine\n",
      "k8s/deploy.yaml": "apiVersion: apps/v1\nkind: Deployment\n",
      "template.yaml": "AWSTemplateFormatVersion: '2010-09-09'\nResources: {}\n",
      "README.md": "# docs",
    });
    const { detected, fileCounts } = detectIacLanguages(dir);
    expect(detected).toContain("terraform");
    expect(detected).toContain("dockerfile");
    expect(detected).toContain("kubernetes");
    expect(detected).toContain("cloudformation");
    expect(fileCounts.terraform).toBe(1);
    expect(fileCounts.dockerfile).toBe(1);
  });

  it("detects a Helm chart as helm without double-counting its templates as kubernetes", () => {
    const dir = workspace({
      "charts/app/Chart.yaml": "apiVersion: v2\nname: app\nversion: 0.1.0\n",
      "charts/app/templates/deployment.yaml":
        "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ .Release.Name }}\n",
      "charts/app/values.yaml": "replicas: 2\n",
    });
    const { detected } = detectIacLanguages(dir);
    expect(detected).toContain("helm");
    expect(detected).not.toContain("kubernetes");
  });

  it("skips vendored/cache dirs", () => {
    const dir = workspace({
      "main.tf": "x",
      "node_modules/pkg/Dockerfile": "FROM node\n",
      ".terraform/modules/m.tf": "y",
    });
    const { detected } = detectIacLanguages(dir);
    expect(detected).toEqual(["terraform"]);
    expect(detected).not.toContain("dockerfile");
  });
});

describe("resolveLanguageScope", () => {
  const detection = {
    detected: ["terraform", "cloudformation", "dockerfile", "pulumi"] as const,
    fileCounts: { terraform: 3, cloudformation: 1, dockerfile: 1, pulumi: 2 },
    truncated: false,
  };

  it("auto scans every detected scannable language, and flags the unscannable ones", () => {
    const scope = resolveLanguageScope("auto", {
      detected: [...detection.detected],
      fileCounts: detection.fileCounts,
      truncated: detection.truncated,
    });
    expect(scope.scanned).toContain("terraform");
    expect(scope.scanned).toContain("cloudformation");
    expect(scope.scanned).toContain("dockerfile");
    // Pulumi is detected but no scanner can read it — surfaced, never scanned.
    expect(scope.scanned).not.toContain("pulumi");
    expect(scope.unsupported.map((u) => u.language)).toEqual(["pulumi"]);
    expect(scope.unsupported[0]?.reason).toMatch(/no static scanner/i);
  });

  it("carries a cut-short detection through, so `detected` is not read as complete", () => {
    const d = { detected: [...detection.detected], fileCounts: detection.fileCounts };
    expect(resolveLanguageScope("auto", { ...d, truncated: false }).truncated).toBe(false);
    expect(resolveLanguageScope("auto", { ...d, truncated: true }).truncated).toBe(true);
  });

  it("'terraform' restores Terraform-only scope", () => {
    const scope = resolveLanguageScope("terraform", {
      detected: [...detection.detected],
      fileCounts: detection.fileCounts,
      truncated: detection.truncated,
    });
    expect(scope.scanned).toEqual(["terraform"]);
  });

  it("a comma list pins an explicit set (terraform always included)", () => {
    const scope = resolveLanguageScope("cloudformation,dockerfile", {
      detected: [...detection.detected],
      fileCounts: detection.fileCounts,
      truncated: detection.truncated,
    });
    expect(scope.scanned).toEqual(["terraform", "cloudformation", "dockerfile"]);
  });

  it("surfaces pulumi as unsupported even when explicitly named in a comma list", () => {
    // an operator explicitly asking for pulumi must still get the honest gap, not
    // a silent accept — pulumi has no static scanner in any mode.
    const scope = resolveLanguageScope("terraform,pulumi", {
      detected: ["terraform", "pulumi"],
      fileCounts: { terraform: 1, pulumi: 2 },
      truncated: false,
    });
    expect(scope.scanned).not.toContain("pulumi");
    expect(scope.unsupported.map((u) => u.language)).toEqual(["pulumi"]);
  });

  it("reports unknown tokens without dropping the valid ones", () => {
    const scope = resolveLanguageScope("cloudformation,klingon", {
      detected: [...detection.detected],
      fileCounts: detection.fileCounts,
      truncated: detection.truncated,
    });
    expect(scope.unknown_tokens).toEqual(["klingon"]);
    expect(scope.scanned).toContain("cloudformation");
  });

  it("defaults to auto when unset", () => {
    const scope = resolveLanguageScope(undefined, {
      detected: ["terraform", "kubernetes"],
      fileCounts: { terraform: 1, kubernetes: 1 },
      truncated: false,
    });
    expect(scope.scanned).toEqual(["terraform", "kubernetes"]);
  });
});

describe("applyScannerAvailability", () => {
  const scope = resolveLanguageScope("terraform,bicep,kubernetes", {
    detected: ["terraform", "bicep", "kubernetes"],
    fileCounts: { terraform: 1, bicep: 1, kubernetes: 1 },
    truncated: false,
  });

  it("moves a language to unsupported when its only covering scanner didn't run", () => {
    // bicep is checkov-only; kubernetes is covered by trivy too.
    const applied = applyScannerAvailability(scope, {
      trivy: true,
      checkov: false,
    });
    expect(applied.scanned).toEqual(["terraform", "kubernetes"]);
    expect(applied.unsupported.map((u) => u.language)).toContain("bicep");
    expect(applied.unsupported.find((u) => u.language === "bicep")?.reason).toMatch(/did not run/);
  });

  it("keeps terraform in scope even when trivy and checkov are both down", () => {
    const applied = applyScannerAvailability(scope, {
      trivy: false,
      checkov: false,
    });
    expect(applied.scanned).toEqual(["terraform"]);
  });

  it("is a no-op when every covering scanner ran", () => {
    expect(applyScannerAvailability(scope, { trivy: true, checkov: true })).toBe(scope);
  });
});

describe("checkovFrameworksFor", () => {
  it("always includes the terraform pair and adds the scoped languages", () => {
    const fws = checkovFrameworksFor(["terraform", "cloudformation", "dockerfile"]);
    expect(fws).toContain("terraform");
    expect(fws).toContain("terraform_json");
    expect(fws).toContain("cloudformation");
    expect(fws).toContain("dockerfile");
  });

  it("never regresses to empty even on an empty scope", () => {
    expect(checkovFrameworksFor([])).toEqual(["terraform", "terraform_json"]);
  });
});

describe("scanner type → language maps", () => {
  it("maps trivy Types (incl. plan variants) to languages", () => {
    expect(trivyTypeToLanguage("terraform")).toBe("terraform");
    expect(trivyTypeToLanguage("terraformplan-json")).toBe("terraform");
    expect(trivyTypeToLanguage("cloudformation")).toBe("cloudformation");
    expect(trivyTypeToLanguage("azure-arm")).toBe("arm");
    expect(trivyTypeToLanguage("dockerfile")).toBe("dockerfile");
    expect(trivyTypeToLanguage("nonsense")).toBeNull();
  });

  it("maps checkov check_types to languages", () => {
    expect(checkovTypeToLanguage("terraform")).toBe("terraform");
    expect(checkovTypeToLanguage("kubernetes")).toBe("kubernetes");
    expect(checkovTypeToLanguage("bicep")).toBe("bicep");
    expect(checkovTypeToLanguage("secrets")).toBeNull();
  });
});

describe("languageOfConcern + inLanguageScope", () => {
  it("prefers the scanner-reported language, else path, else terraform", () => {
    expect(
      languageOfConcern({
        language: "kubernetes",
        location: { file: "d.yaml" },
      }),
    ).toBe("kubernetes");
    expect(languageOfConcern({ location: { file: "Dockerfile" } })).toBe("dockerfile");
    // fmt/validate/tflint concerns carry no language + a .tf file → terraform.
    expect(languageOfConcern({ location: { file: "main.tf" } })).toBe("terraform");
    // a reviewer concern with an unknowable file stays in the core scope.
    expect(languageOfConcern({ location: { file: "(unknown)" } })).toBe("terraform");
  });

  it("in-scope filter keeps only the scanned languages", () => {
    const scope = { scanned: ["terraform", "dockerfile"] as const };
    const keep = inLanguageScope({ scanned: [...scope.scanned] });
    expect(keep({ language: "dockerfile", location: { file: "Dockerfile" } })).toBe(true);
    expect(keep({ location: { file: "main.tf" } })).toBe(true);
    expect(keep({ language: "kubernetes", location: { file: "d.yaml" } })).toBe(false);
  });
});

/**
 * Terraform rarely lives alone. The repo that has `.tf` beside a dozen Python
 * Lambdas is the ordinary case, not the exotic one, and detection has to survive
 * it — because what detection misses, checkov is never told to scan, and those
 * findings do not come back as a gap. They simply are not there.
 */
describe("detection in a repo that is not only Terraform", () => {
  function mixedRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), "iw-mixed-"));
    // application code, in quantity, sorted BEFORE the manifests below
    mkdirSync(join(dir, "aaa-lambdas", "src"), { recursive: true });
    for (let i = 0; i < 30; i++) {
      writeFileSync(
        join(dir, "aaa-lambdas", "src", `h${i}.py`),
        "def handler(e, c):\n    return 1\n",
      );
    }
    // ...and the IaC that must still be found behind it
    mkdirSync(join(dir, "zzz-k8s"), { recursive: true });
    writeFileSync(join(dir, "zzz-k8s", "deploy.yaml"), "apiVersion: apps/v1\nkind: Deployment\n");
    writeFileSync(join(dir, "zzz-k8s", "Dockerfile"), "FROM alpine:3.20\n");
    return dir;
  }

  it("does not let application code crowd out the IaC behind it", () => {
    // A budget smaller than the pile of .py files. Before, every one of them
    // drew down this cap and detection stopped before `zzz-k8s` — checkov then
    // ran without `--framework kubernetes` and reported nothing about it.
    const d = detectIacLanguages(mixedRepo(), { fileCap: 5 });
    expect(d.detected).toContain("kubernetes");
    expect(d.detected).toContain("dockerfile");
    expect(d.truncated).toBe(false);
  });

  it("widens checkov to the frameworks that mixed repo actually needs", () => {
    // the consequence the test above exists for, stated end to end.
    const frameworks = checkovFrameworksFor(
      detectIacLanguages(mixedRepo(), { fileCap: 5 }).detected,
    );
    expect(frameworks).toContain("kubernetes");
    expect(frameworks).toContain("dockerfile");
    expect(frameworks).toContain("terraform");
  });

  it("counts only classified files, so irrelevant ones cost nothing", () => {
    const d = detectIacLanguages(mixedRepo());
    const total = Object.values(d.fileCounts).reduce((n, v) => n + (v ?? 0), 0);
    expect(total).toBe(2); // the manifest and the Dockerfile; not the 30 .py files
  });

  it("says so when a bound really did stop the walk", () => {
    // The honest half: the budget still exists, and hitting it is reported
    // rather than passed off as a complete inventory.
    const d = detectIacLanguages(mixedRepo(), { visitBudget: 3 });
    expect(d.truncated).toBe(true);
  });
});
