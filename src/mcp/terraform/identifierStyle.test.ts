import { describe, expect, it } from "vitest";
import {
  identifierProblem,
  scanIdentifierStyle,
  suggestLabel,
  toSnakeCase,
} from "#app/mcp/terraform/identifierStyle";

const file = (path: string, hcl: string) => ({ path, hcl });

describe("toSnakeCase", () => {
  it.each([
    ["WebServer", "web_server"],
    ["webServer1", "web_server1"],
    ["StorageAcct-1", "storage_acct_1"],
    ["HTTPListener", "http_listener"],
    ["already_snake", "already_snake"],
    ["--x--", "x"],
  ])("%s → %s", (from, to) => {
    expect(toSnakeCase(from)).toBe(to);
  });
});

describe("identifierProblem", () => {
  it("accepts snake_case labels", () => {
    expect(identifierProblem("aws_instance", "web")).toBeNull();
    expect(identifierProblem("aws_instance", "web_1")).toBeNull();
    expect(identifierProblem("", "network")).toBeNull();
  });

  it("reports capitals, dashes, double and trailing underscores, and a leading digit or underscore", () => {
    for (const name of ["Web", "web-server", "web__server", "web_", "_web", "1web"]) {
      expect(identifierProblem("aws_instance", name), name).not.toBeNull();
    }
  });

  it("reports a label that repeats its full type, in any case", () => {
    expect(identifierProblem("aws_instance", "aws_instance_web")).toContain("repeats its type");
    expect(identifierProblem("aws_instance", "Aws_Instance")).toContain("repeats its type");
  });

  it("does not treat part of the type as a repeat", () => {
    // `resource_group` is the usual label for an `azurerm_resource_group`.
    expect(identifierProblem("azurerm_resource_group", "resource_group")).toBeNull();
  });
});

describe("suggestLabel", () => {
  it("drops the repeated type and falls back to `main` when nothing is left", () => {
    expect(suggestLabel("aws_instance", "aws_instance_web")).toBe("web");
    expect(suggestLabel("aws_instance", "aws_instance")).toBe("main");
  });

  it("offers nothing that would not be a valid snake_case label", () => {
    expect(suggestLabel("aws_instance", "1st")).toBeNull();
  });
});

describe("scanIdentifierStyle", () => {
  const hcl = `resource "aws_instance" "WebServer" {
  ami = "ami-1"
}

data "aws_ami" "Ubuntu-Latest" {}

module "Network" {
  source = "./network"
}

resource "aws_s3_bucket" "logs" {}
`;

  it("reports nothing while the style is off", () => {
    expect(scanIdentifierStyle([file("main.tf", hcl)], "off")).toEqual([]);
  });

  it("reports each departing resource, data and module label at its header line", () => {
    const concerns = scanIdentifierStyle([file("main.tf", hcl)], "snake_case");
    expect(concerns.map((c) => [c.rule_id, c.location.line, c.severity, c.category])).toEqual([
      ["arkwarden:identifier-style", 1, "low", "style"],
      ["arkwarden:identifier-style", 5, "low", "style"],
      ["arkwarden:identifier-style", 7, "low", "style"],
    ]);
  });

  it("names the moved block for resources and modules, and none for a data source", () => {
    const [resource, data, mod] = scanIdentifierStyle([file("main.tf", hcl)], "snake_case");
    expect(resource?.remediation_hint).toContain(
      "moved { from = aws_instance.WebServer to = aws_instance.web_server }",
    );
    expect(data?.remediation_hint).toContain("data.aws_ami.ubuntu_latest");
    expect(data?.remediation_hint).toContain("no `moved {}` block is needed");
    expect(mod?.remediation_hint).toContain("moved { from = module.Network to = module.network }");
  });

  it("withholds a suggestion that collides with a label in the same directory", () => {
    const concerns = scanIdentifierStyle(
      [
        file("a/main.tf", `resource "aws_instance" "Web" {}`),
        file("a/other.tf", `resource "aws_instance" "web" {}`),
      ],
      "snake_case",
    );
    expect(concerns).toHaveLength(1);
    expect(concerns[0]?.remediation_hint).not.toContain("moved { from");
    expect(concerns[0]?.remediation_hint).toContain("not already used in this directory");
  });

  it("never suggests one label for two blocks", () => {
    const concerns = scanIdentifierStyle(
      [
        file(
          "main.tf",
          `resource "aws_instance" "WebServer" {}\nresource "aws_instance" "web-server" {}`,
        ),
      ],
      "snake_case",
    );
    expect(
      concerns.map((c) => c.remediation_hint?.includes("to = aws_instance.web_server")),
    ).toEqual([true, false]);
  });

  it("checks collisions per directory, since an address is unique only within one", () => {
    const concerns = scanIdentifierStyle(
      [
        file("a/main.tf", `resource "aws_instance" "Web" {}`),
        file("b/main.tf", `resource "aws_instance" "web" {}`),
      ],
      "snake_case",
    );
    expect(concerns[0]?.remediation_hint).toContain("to = aws_instance.web }");
  });

  it("does not judge variable, output or local names", () => {
    const concerns = scanIdentifierStyle(
      [
        file(
          "main.tf",
          `variable "VpcId" {}\noutput "VpcId" { value = 1 }\nlocals { MyLocal = 1 }`,
        ),
      ],
      "snake_case",
    );
    expect(concerns).toEqual([]);
  });
  describe("scanIdentifierStyle with a hostile label", () => {
    it("quotes the label as a code span in the evidence and the hint", () => {
      const [c] = scanIdentifierStyle(
        [file("main.tf", `resource "aws_instance" "Web\`@octocat [a](http://e.example)" {\n}\n`)],
        "snake_case",
      );
      expect(c?.evidence).toContain("`aws_instance.Web @octocat [a](http://e.example)`");
      expect(c?.remediation_hint).toContain("`aws_instance.Web @octocat [a](http://e.example)`");
      expect(`${c?.evidence}${c?.remediation_hint}`).not.toContain("Web`@");
    });
  });
});
