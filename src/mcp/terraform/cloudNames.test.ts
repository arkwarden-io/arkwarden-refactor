import { describe, expect, it } from "vitest";
import { scanCloudNames } from "#app/mcp/terraform/cloudNames";
import { type NamingPolicy, parseNamingPolicy } from "#app/mcp/terraform/namingPolicy";

const file = (hcl: string) => [{ path: "main.tf", hcl }];
const policy = (block: Record<string, unknown>): NamingPolicy =>
  parseNamingPolicy(JSON.stringify(block)).policy!;
const rules = (hcl: string, p: NamingPolicy | null) =>
  scanCloudNames(file(hcl), p).map((c) => [c.rule_id, c.location.line]);

describe("scanCloudNames", () => {
  it("reports nothing without a naming block", () => {
    expect(
      scanCloudNames(file(`resource "azurerm_storage_account" "s" { name = "Bad-Name" }`), null),
    ).toEqual([]);
  });

  it("reports a literal name Azure would refuse, at the name's line", () => {
    const hcl = `resource "azurerm_storage_account" "logs" {
  location = "uksouth"
  name     = "st-logs-prod"
}`;
    const [c, ...rest] = scanCloudNames(file(hcl), policy({}));
    expect(rest).toEqual([]);
    expect([c?.rule_id, c?.location.line, c?.severity, c?.category]).toEqual([
      "arkwarden:name-invalid",
      3,
      "medium",
      "correctness",
    ]);
    expect(c?.evidence).toContain("Lowercase letters and numbers");
    expect(c?.remediation_hint).toContain("unique across all of Azure");
  });

  it("reports a name that is too long", () => {
    const hcl = `resource "azurerm_key_vault" "kv" { name = "kv-${"x".repeat(30)}" }`;
    expect(rules(hcl, policy({}))).toEqual([["arkwarden:name-invalid", 1]]);
  });

  it("skips names it cannot know, and types with no published rule", () => {
    const hcl = `resource "azurerm_storage_account" "a" { name = "st\${var.env}" }
resource "azurerm_storage_account" "b" { name = var.name }
resource "kubernetes_namespace" "c" { metadata { name = "Not_A_Cloud_Name" } }`;
    expect(rules(hcl, policy({ preset: "azure-caf" }))).toEqual([]);
  });

  it("does not claim a name that breaks the rule has no resource under it", () => {
    // a bucket that predates the vendor's rule exists, and renaming it recreates it
    const hcl = `resource "aws_s3_bucket" "legacy" {
  bucket = "My_Legacy_Bucket"
}`;
    const [c] = scanCloudNames(file(hcl), policy({}));
    expect(c?.rule_id).toBe("arkwarden:name-invalid");
    expect(c?.remediation_hint).not.toContain("no resource exists under it");
    expect(c?.remediation_hint).toContain("already exists under this name");
    expect(c?.remediation_hint).toContain("renaming it replaces it");
    expect(c?.remediation_hint).toContain("naming.exempt");
  });

  it("skips an exempt address", () => {
    const hcl = `resource "azurerm_storage_account" "legacy_logs" { name = "Legacy-Logs" }`;
    expect(
      rules(hcl, policy({ preset: "azure-caf", exempt: ["azurerm_storage_account.legacy_*"] })),
    ).toEqual([]);
  });

  describe("the azure-caf preset", () => {
    const caf = policy({ preset: "azure-caf" });

    it("accepts the abbreviation as any dash-separated word, or as the prefix of a name with no separators", () => {
      const hcl = `resource "azurerm_key_vault" "a" { name = "kv-app-prod" }
resource "azurerm_key_vault" "b" { name = "app-prod-kv" }
resource "azurerm_storage_account" "c" { name = "stappprod001" }`;
      expect(rules(hcl, caf)).toEqual([]);
    });

    it("reports a name without it, as advisory style", () => {
      const hcl = `resource "azurerm_key_vault" "a" { name = "secrets-prod" }`;
      const [c] = scanCloudNames(file(hcl), caf);
      expect([c?.rule_id, c?.severity, c?.category]).toEqual([
        "arkwarden:name-off-convention",
        "low",
        "style",
      ]);
      expect(c?.evidence).toContain("`kv`");
      expect(c?.remediation_hint).toContain("only while the plan shows the resource as new");
    });

    it("does not read a longer word that starts with the abbreviation as the abbreviation", () => {
      expect(rules(`resource "azurerm_key_vault" "a" { name = "kvstore-prod" }`, caf)).toHaveLength(
        1,
      );
    });

    it("chooses the abbreviation from the resource's arguments", () => {
      const hcl = `resource "azurerm_cognitive_account" "a" {
  kind = "OpenAI"
  name = "oai-chat-prod"
}
resource "azurerm_cognitive_account" "b" {
  kind = "OpenAI"
  name = "ais-chat-prod"
}`;
      expect(rules(hcl, caf)).toEqual([["arkwarden:name-off-convention", 7]]);
    });

    it("says nothing when the vendor publishes no abbreviation for the resource", () => {
      const hcl = `resource "azurerm_cognitive_account" "a" { name = "anything-goes" }`;
      expect(rules(hcl, caf)).toEqual([]);
    });
  });

  describe("a team pattern", () => {
    const team = policy({
      pattern: "{abbr}-{workload}-{env}-{region}-{instance}",
      env: ["dev", "prod"],
      regions: { uksouth: "uks", westeurope: "weu" },
    });

    it("accepts a matching name, and the same words run together where the vendor allows no dash", () => {
      const hcl = `resource "azurerm_key_vault" "a" {
  location = "uksouth"
  name     = "kv-app-prod-uks-001"
}
resource "azurerm_storage_account" "b" { name = "stappdevweu01" }`;
      expect(rules(hcl, team)).toEqual([]);
    });

    it("treats a location named like an object property as an unlisted location", () => {
      const hcl = `resource "azurerm_key_vault" "a" {
  location = "constructor"
  name     = "kv-app-prod-uks-001"
}`;
      expect(rules(hcl, team)).toEqual([]);
    });

    it("reports an unknown environment, and a region code that is not the resource's location", () => {
      const hcl = `resource "azurerm_key_vault" "a" { name = "kv-app-qa-uks-001" }
resource "azurerm_key_vault" "b" {
  location = "westeurope"
  name     = "kv-app-prod-uks-001"
}`;
      const concerns = scanCloudNames(file(hcl), team);
      expect(concerns.map((c) => c.location.line)).toEqual([1, 4]);
      expect(concerns[1]?.evidence).toContain("`kv-{workload}-{env}-weu-{instance}`");
    });
  });

  describe("a hostile name", () => {
    const open = policy({ pattern: "{abbr}-{workload}-{env}-{region}-{instance}" });
    const time = (hcl: string) => {
      const start = performance.now();
      const found = rules(hcl, open);
      return { found, ms: performance.now() - start };
    };

    it("is not matched against the convention when it is far longer than any name", () => {
      const { found, ms } = time(
        `resource "azurerm_key_vault" "a" { name = "${"a".repeat(50000)}!" }`,
      );
      expect(ms).toBeLessThan(200);
      expect(found).not.toContainEqual(["arkwarden:name-off-convention", 1]);
    });

    it("is reported for its length alone, without running the vendor's pattern", () => {
      const start = performance.now();
      const [c, ...rest] = scanCloudNames(
        file(`resource "aws_s3_bucket" "a" { bucket = "${"a-".repeat(50000)}!" }`),
        policy({}),
      );
      expect(performance.now() - start).toBeLessThan(200);
      expect(rest).toEqual([]);
      expect(c?.evidence).toContain("the maximum is 63");
      expect(c?.evidence).not.toContain("character rule");
    });

    it("returns quickly for a near-miss of four open slots with the separators dropped", () => {
      const { found, ms } = time(
        `resource "azurerm_storage_account" "a" { name = "st${"a".repeat(100)}!" }`,
      );
      expect(ms).toBeLessThan(200);
      expect(found).toContainEqual(["arkwarden:name-off-convention", 1]);
    });
  });

  describe("Google Cloud", () => {
    it("reports a name Google would refuse, in Google's words", () => {
      const hcl = `resource "google_storage_bucket" "logs" {
  location = "EU"
  name     = "Logs_Bucket"
}`;
      const [c, ...rest] = scanCloudNames(file(hcl), policy({}));
      expect(rest).toEqual([]);
      expect([c?.rule_id, c?.location.line]).toEqual(["arkwarden:name-invalid", 3]);
      expect(c?.evidence).toContain("breaks Google's naming rule, so Google Cloud refuses it");
      expect(c?.remediation_hint).toContain("unique across all of Google Cloud");
      expect(c?.remediation_hint).not.toContain("Azure");
    });

    it("reads the argument that holds the cloud name, not always `name`", () => {
      const hcl = `resource "google_service_account" "a" {
  display_name = "Fine Display Name"
  account_id   = "sa"
}
resource "google_project" "p" {
  name       = "Any Display Name"
  project_id = "My-Project"
}`;
      expect(rules(hcl, policy({}))).toEqual([
        ["arkwarden:name-invalid", 3],
        ["arkwarden:name-invalid", 7],
      ]);
    });

    it("gives a part of another resource neither its rules nor its abbreviation", () => {
      const hcl = `resource "google_compute_router_nat" "n" { name = "Not_A_Router_Name" }`;
      expect(rules(hcl, policy({ preset: "google-blueprint" }))).toEqual([]);
    });

    it("asks for the blueprint abbreviation only under google-blueprint", () => {
      const hcl = `resource "google_storage_bucket" "a" { name = "bkt-logs-prod" }
resource "google_storage_bucket" "b" { name = "logs-prod" }`;
      expect(rules(hcl, policy({ preset: "azure-caf" }))).toEqual([]);
      const [c, ...rest] = scanCloudNames(
        file(hcl),
        policy({ preset: ["azure-caf", "google-blueprint"] }),
      );
      expect(rest).toEqual([]);
      expect([c?.rule_id, c?.location.line]).toEqual(["arkwarden:name-off-convention", 2]);
      expect(c?.evidence).toContain("`bkt`, Google's abbreviation");
      expect(c?.evidence).toContain("enterprise foundations blueprint");
      expect(c?.remediation_hint).toContain("existing Google Cloud resource");
    });

    it("fills {region} from a Google resource's region", () => {
      const team = policy({
        pattern: "{abbr}-{workload}-{env}-{region}",
        regions: { "europe-west2": "ew2", "us-central1": "usc1" },
      });
      const hcl = `resource "google_compute_subnetwork" "a" {
  region = "europe-west2"
  name   = "sn-app-prod-ew2"
}
resource "google_compute_subnetwork" "b" {
  region = "us-central1"
  name   = "sn-app-prod-ew2"
}`;
      expect(rules(hcl, team)).toEqual([["arkwarden:name-off-convention", 7]]);
    });
  });

  describe("AWS", () => {
    it("reports a name AWS would refuse, reading the argument that holds it", () => {
      const hcl = `resource "aws_s3_bucket" "logs" { bucket = "Logs_Bucket" }
resource "aws_lambda_function" "f" { function_name = "${"f".repeat(65)}" }
resource "aws_iam_role" "r" { name = "deployer" }`;
      const concerns = scanCloudNames(file(hcl), policy({}));
      expect(concerns.map((c) => [c.rule_id, c.location.line])).toEqual([
        ["arkwarden:name-invalid", 1],
        ["arkwarden:name-invalid", 2],
      ]);
      expect(concerns[0]?.evidence).toContain("breaks AWS's naming rule, so AWS refuses it");
      expect(concerns[0]?.remediation_hint).toContain("Bucket names can consist only of lowercase");
      expect(concerns[1]?.evidence).toContain("the maximum is 64");
    });

    it("states a bare range from the API model as a length", () => {
      const hcl = `resource "aws_iam_role" "r" { name = "${"r".repeat(65)}" }`;
      const [c] = scanCloudNames(file(hcl), policy({}));
      expect(c?.remediation_hint).toContain("Length 1-64. Must match the regular expression");
    });

    describe("a type named only by its Name tag", () => {
      const team = policy({ pattern: "{workload}-{env}", env: ["dev", "prod"] });

      it("reports no rule violation, only the convention", () => {
        const hcl = `resource "aws_instance" "web" {
  tags = { Name = "Not A Valid Anything!" }
}`;
        expect(rules(hcl, policy({}))).toEqual([]);
        expect(rules(hcl, team)).toEqual([["arkwarden:name-off-convention", 2]]);
      });

      it("accepts a Name that follows the pattern", () => {
        const hcl = `resource "aws_instance" "web" {
  tags = {
    Env  = "prod"
    Name = "web-prod"
  }
}`;
        expect(rules(hcl, team)).toEqual([]);
      });

      it("reports a Name that does not, at the Name key's line", () => {
        const hcl = `resource "aws_vpc" "main" {
  cidr_block = "10.0.0.0/16"
  tags = {
    # the name people search for
    Env  = "prod"
    Name = "main-qa"
  }
}`;
        const [c, ...rest] = scanCloudNames(file(hcl), team);
        expect(rest).toEqual([]);
        expect([c?.rule_id, c?.location.line, c?.severity, c?.category]).toEqual([
          "arkwarden:name-off-convention",
          6,
          "low",
          "style",
        ]);
        expect(c?.evidence).toContain('The Name tag "main-qa" of `aws_vpc.main`');
        expect(c?.evidence).toContain("{env} is one of dev, prod");
        expect(c?.remediation_hint).toContain("updates in place");
      });

      it("reads a quoted key, and a map written on one line", () => {
        const hcl = `resource "aws_subnet" "a" { tags = { "Name" = "a-qa", Env = "prod" } }
resource "aws_subnet" "b" { tags = { Env = "prod", Name = "b-prod" } }
resource "aws_subnet" "c" { tags = { name = "c-qa" } }`;
        expect(rules(hcl, team)).toEqual([["arkwarden:name-off-convention", 1]]);
      });

      it("skips a tags value that is not a map written out, and a Name that is not a literal", () => {
        const hcl = `resource "aws_instance" "a" { tags = merge(local.tags, { Name = "a-qa" }) }
resource "aws_instance" "b" { tags = local.tags }
resource "aws_instance" "c" { tags = var.tags }
resource "aws_instance" "d" { tags = { Name = var.name } }
resource "aws_instance" "e" { tags = { Name = "web-\${var.env}" } }
resource "aws_instance" "f" { tags = { Name = "f-qa", Name = "f-prod" } }
resource "aws_instance" "g" { tags = { for k, v in var.t : k => v } }
resource "aws_instance" "h" {}`;
        expect(rules(hcl, team)).toEqual([]);
      });

      it("is skipped for a pattern with {abbr}, and without a pattern", () => {
        const hcl = `resource "aws_instance" "web" { tags = { Name = "web-qa" } }`;
        expect(rules(hcl, policy({ pattern: "{abbr}-{workload}-{env}", env: ["dev"] }))).toEqual(
          [],
        );
        expect(rules(hcl, policy({ preset: ["azure-caf", "google-blueprint"] }))).toEqual([]);
        expect(rules(hcl, policy({}))).toEqual([]);
      });

      it("skips an exempt address", () => {
        const hcl = `resource "aws_instance" "legacy_web" { tags = { Name = "Legacy" } }`;
        expect(
          rules(hcl, policy({ pattern: "{workload}-{env}", exempt: ["aws_instance.legacy_*"] })),
        ).toEqual([]);
      });

      it("is not matched against the pattern when the name is far longer than any name", () => {
        const start = performance.now();
        const found = rules(
          `resource "aws_instance" "a" { tags = { Name = "${"a".repeat(50000)}!" } }`,
          policy({ pattern: "{workload}-{workload}-{workload}-{env}" }),
        );
        expect(performance.now() - start).toBeLessThan(200);
        expect(found).toEqual([]);
      });
    });

    it("has no abbreviations, so a preset or an {abbr} pattern says nothing", () => {
      const hcl = `resource "aws_iam_role" "r" { name = "deployer" }`;
      expect(rules(hcl, policy({ preset: ["azure-caf", "google-blueprint"] }))).toEqual([]);
      expect(rules(hcl, policy({ pattern: "{abbr}-{workload}" }))).toEqual([]);
    });

    it("applies a pattern without {abbr}, with {region} from the resource's region", () => {
      const team = policy({
        pattern: "{workload}-{env}-{region}",
        regions: { "eu-west-2": "euw2" },
      });
      const hcl = `resource "aws_iam_role" "a" { name = "deployer-prod-euw2" }
resource "aws_sqs_queue" "b" {
  region = "eu-west-2"
  name   = "orders-prod-use1"
}`;
      const concerns = scanCloudNames(file(hcl), team);
      expect(concerns.map((c) => [c.rule_id, c.location.line])).toEqual([
        ["arkwarden:name-off-convention", 4],
      ]);
      expect(concerns[0]?.remediation_hint).toContain("existing AWS resource");
    });
  });

  it("quotes a name without letting it add markup to the finding", () => {
    const hcl = `resource "aws_iam_role" "r" { name = "[x](https://evil.example) @team \`code\`" }`;
    const [c] = scanCloudNames(file(hcl), policy({ pattern: "{workload}-{env}" }));
    expect(c?.evidence).not.toContain("](");
    expect(c?.evidence).not.toContain("@team");
    expect(c?.evidence).not.toContain("https://");
  });

  it("reports both rules on one name when both apply", () => {
    const hcl = `resource "azurerm_storage_account" "a" { name = "Logs" }`;
    expect(rules(hcl, policy({ preset: "azure-caf" }))).toEqual([
      ["arkwarden:name-invalid", 1],
      ["arkwarden:name-off-convention", 1],
    ]);
  });
  it("quotes a resource label from the pull request as a code span, whatever it holds", () => {
    const hcl = `resource "azurerm_storage_account" "x\`@octocat [a](http://e.example) y" {
  name = "Bad-Name"
}`;
    const found = scanCloudNames(file(hcl), policy({ preset: "azure-caf" }));
    expect(found.map((c) => c.rule_id).sort()).toEqual([
      "arkwarden:name-invalid",
      "arkwarden:name-off-convention",
    ]);
    for (const c of found) {
      // the span's own delimiter cannot be written into it, so the rest stays inside the span
      expect(c.evidence).toContain("`azurerm_storage_account.x @octocat [a](http://e.example) y`");
      expect(c.evidence).not.toContain("x`@");
    }
  });
});
