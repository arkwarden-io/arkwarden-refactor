import { describe, expect, it } from "vitest";
import type { SourceFile } from "#app/mcp/terraform/tree";
import {
  findVersionRequirements,
  scanVersionRequirements,
} from "#app/mcp/terraform/versionRequirements";

const ids = (files: SourceFile[]) =>
  scanVersionRequirements(files)
    .map((c) => c.rule_id.replace("infraweaver:", ""))
    .sort();

/** a conforming root: provider configured, both requirements declared, pinned.
 *  `~> 1.9`, not `>= 1.9.0` — the core constraint is held to the same one-major
 *  boundary as the providers' (unpinned-required-version). */
const CONFORMING = `terraform {
  required_version = "~> 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = "eu-west-2"
}

resource "aws_s3_bucket" "data" {
  bucket = "b"
}`;

describe("findVersionRequirements — what counts as a root", () => {
  it("checks a dir that configures a provider", () => {
    const roots = findVersionRequirements([{ path: "main.tf", hcl: `provider "aws" {}` }]);
    expect(roots).toHaveLength(1);
    expect(roots[0]?.via).toBe("provider-or-backend");
  });

  it("checks a dir that configures a backend but no provider", () => {
    const roots = findVersionRequirements([
      { path: "main.tf", hcl: `terraform {\n  backend "s3" {\n    bucket = "state"\n  }\n}` },
    ]);
    expect(roots).toHaveLength(1);
    expect(roots[0]?.via).toBe("provider-or-backend");
  });

  it("does NOT check a child module when a real root exists", () => {
    // the module inherits its caller's provider and constraints, so reporting it
    // tells somebody to fix a file that is not the problem.
    const roots = findVersionRequirements([
      {
        path: "env/dev/main.tf",
        hcl: `${CONFORMING}\nmodule "s3" {\n  source = "../../modules/s3"\n}`,
      },
      {
        path: "modules/s3/main.tf",
        hcl: `variable "n" {}\nresource "aws_s3_bucket" "this" {\n  bucket = var.n\n}`,
      },
    ]);
    expect(roots.map((r) => r.dir)).toEqual(["env/dev"]);
  });

  it("falls back when NOTHING in the tree configures a provider or backend", () => {
    // the case that matters most, and the one the provider/backend test cannot
    // see: the absence of those declarations IS the smell. `terraform-bad` is
    // exactly this shape — resources, no provider, no `terraform {}` block.
    const roots = findVersionRequirements([
      { path: "main.tf", hcl: `resource "aws_s3_bucket" "data" {\n  bucket = "b"\n}` },
    ]);
    expect(roots).toHaveLength(1);
    expect(roots[0]?.via).toBe("no-root-found");
  });

  it("still excludes called modules under the fallback", () => {
    const roots = findVersionRequirements([
      { path: "main.tf", hcl: `module "s3" {\n  source = "./modules/s3"\n}` },
      {
        path: "modules/s3/main.tf",
        hcl: `variable "n" {}\nresource "aws_s3_bucket" "this" {\n  bucket = var.n\n}`,
      },
    ]);
    expect(roots.map((r) => r.dir)).toEqual([""]);
  });

  it("resolves a module source relative to the DECLARING dir", () => {
    // `./modules/x` written inside `env/dev` is `env/dev/modules/x`, not
    // `modules/x` — resolving against the repo root would leave the real module
    // unexcluded and exclude a directory that may not exist.
    const roots = findVersionRequirements([
      { path: "env/dev/main.tf", hcl: `module "s3" {\n  source = "./modules/s3"\n}` },
      {
        path: "env/dev/modules/s3/main.tf",
        hcl: `variable "n" {}\nresource "aws_s3_bucket" "this" {\n  bucket = var.n\n}`,
      },
    ]);
    expect(roots.map((r) => r.dir)).toEqual(["env/dev"]);
  });

  it("ignores a dir with no infrastructure at all under the fallback", () => {
    expect(findVersionRequirements([{ path: "vars.tf", hcl: `variable "a" {}` }])).toEqual([]);
  });
});

describe("missing-required-version / missing-required-providers", () => {
  it("says nothing about a conforming root", () => {
    expect(ids([{ path: "main.tf", hcl: CONFORMING }])).toEqual([]);
  });

  it("reports both when a root declares neither", () => {
    expect(
      ids([{ path: "main.tf", hcl: `provider "aws" {}\nresource "aws_s3_bucket" "a" {}` }]),
    ).toEqual(["missing-required-providers", "missing-required-version"]);
  });

  it("accepts a declaration made in a SIBLING file", () => {
    // splitting `versions.tf` from `main.tf` is the common layout; a per-file
    // scan would report the second file as missing what the first declares.
    expect(
      ids([
        { path: "versions.tf", hcl: `terraform {\n  required_version = "~> 1.9"\n}` },
        { path: "main.tf", hcl: `provider "aws" {}` },
      ]),
    ).toEqual(["missing-required-providers"]);
  });

  it("a required_version OUTSIDE any terraform block does not satisfy presence", () => {
    // Terraform only honours the argument inside a `terraform {}` block; a
    // stray top-level assignment satisfied the old whole-file regex.
    expect(
      ids([{ path: "main.tf", hcl: `required_version = "~> 1.9"\nprovider "aws" {}` }]),
    ).toEqual(["missing-required-providers", "missing-required-version"]);
  });

  it("anchors a missing declaration on the terraform block when one exists", () => {
    const [concern] = scanVersionRequirements([
      {
        path: "main.tf",
        hcl: `# a comment\n\nterraform {\n  required_version = "~> 1.9"\n}\n\nprovider "aws" {}`,
      },
    ]);
    expect(concern?.rule_id).toBe("infraweaver:missing-required-providers");
    // the fix is an argument INSIDE that block, so that is where a reviewer
    // should be sent — not line 1 of an arbitrary file.
    expect(concern?.location).toEqual({ file: "main.tf", line: 3 });
  });

  it("anchors on versions.tf by convention when there is no terraform block", () => {
    const [concern] = scanVersionRequirements([
      { path: "main.tf", hcl: `provider "aws" {}\nresource "aws_s3_bucket" "a" {}` },
      { path: "versions.tf", hcl: `# empty by convention` },
    ]);
    expect(concern?.location.file).toBe("versions.tf");
  });
});

describe("unpinned-provider-version", () => {
  const withConstraint = (version: string | null): SourceFile[] => [
    {
      path: "main.tf",
      hcl: `terraform {
  required_version = "~> 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
${version === null ? "" : `      version = "${version}"\n`}    }
  }
}

provider "aws" {}`,
    },
  ];

  it.each(["~> 5.0", "~> 5", "~> 5.1.2", "5.1.2", ">= 4.0, < 5.0"])(
    "%s is confined to one major, so it is NOT reported",
    (version) => {
      // `~> 5.0` is the ecosystem norm. Flagging it would bury the cases that
      // matter, which is how a rule stops being read.
      expect(ids(withConstraint(version))).toEqual([]);
    },
  );

  it.each([">= 4.0", ">= 4.0, < 6.0", "> 3.2"])(
    "%s admits several majors, so it IS reported",
    (version) => {
      expect(ids(withConstraint(version))).toEqual(["unpinned-provider-version"]);
    },
  );

  it("reports a provider declared with no version at all", () => {
    expect(ids(withConstraint(null))).toEqual(["unpinned-provider-version"]);
  });

  it("distinguishes 'no constraint' from 'a floating one' in the evidence", () => {
    const none = scanVersionRequirements(withConstraint(null))[0];
    const floating = scanVersionRequirements(withConstraint(">= 4.0"))[0];
    expect(none?.evidence).toMatch(/no `version` constraint/);
    expect(floating?.evidence).toMatch(/`>= 4\.0`.*more than one major/);
  });

  it("suggests the pin on the major the constraint already uses, never another", () => {
    // a module repo's example written `>= 6.42` was told to pin `~> 5.0` — a
    // downgrade across the very boundary the rule exists to protect
    expect(scanVersionRequirements(withConstraint(">= 6.42"))[0]?.remediation_hint).toMatch(
      /pessimistic operator — `~> 6\.42` —/,
    );
    expect(scanVersionRequirements(withConstraint("> 3"))[0]?.remediation_hint).toMatch(
      /`~> 3\.0`/,
    );
    expect(scanVersionRequirements(withConstraint(null))[0]?.remediation_hint).toMatch(
      /`~> <major>\.0`, on the major you have tested/,
    );
  });

  it("anchors on the provider's own line, not the file head", () => {
    const [concern] = scanVersionRequirements(withConstraint(">= 4.0"));
    expect(concern?.location.file).toBe("main.tf");
    expect(concern?.location.line).toBeGreaterThan(1);
  });

  // The commonest estate shape of all — one root, `main.tf` at the top — gives
  // the grouping an empty directory name, and a finding that renders that name
  // literally says the offender is ``, which reads as a bug in the report. The
  // phrase is shared with the interface rules, so this pins the wording rather
  // than just its non-emptiness: the two rule families must not drift apart on
  // how they name the same directory.
  it("names a top-level root in words, not as an empty path", () => {
    const [concern] = scanVersionRequirements([
      { path: "main.tf", hcl: `provider "aws" {\n  region = "eu-west-2"\n}\n` },
    ]);
    expect(concern?.evidence).toContain("the repository root");
    expect(concern?.evidence).not.toContain("``");
  });
});

describe("unpinned-required-version", () => {
  const withCore = (constraint: string): SourceFile[] => [
    {
      path: "main.tf",
      hcl: `terraform {
  required_version = "${constraint}"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {}`,
    },
  ];

  it.each(["~> 1.9", "~> 1", "1.9.5", ">= 1.5, < 2.0"])(
    "%s is confined to one major, so it is NOT reported",
    (constraint) => {
      expect(ids(withCore(constraint))).toEqual([]);
    },
  );

  it.each([">= 0.12", ">= 1.5", "> 1.0"])(
    "%s admits more than one major of the CLI, so it IS reported",
    (constraint) => {
      // the audit's headline case: `>= 0.12` passed "present and pinned" while
      // pinning nothing — presence was the whole test.
      expect(ids(withCore(constraint))).toEqual(["unpinned-required-version"]);
    },
  );

  it("anchors on the required_version line and quotes the constraint", () => {
    const [concern] = scanVersionRequirements(withCore(">= 0.12"));
    expect(concern?.rule_id).toBe("infraweaver:unpinned-required-version");
    expect(concern?.location).toEqual({ file: "main.tf", line: 2 });
    expect(concern?.evidence).toContain(`required_version = ">= 0.12"`);
  });

  it("does not judge a value that is not a plain string constraint", () => {
    // an expression is not judged — the rule refuses on what it establishes,
    // and presence is still satisfied.
    expect(
      ids([
        {
          path: "main.tf",
          hcl: `terraform {\n  required_version = var.tf_version\n  required_providers {\n    aws = { source = "hashicorp/aws", version = "~> 5.0" }\n  }\n}\nprovider "aws" {}`,
        },
      ]),
    ).toEqual([]);
  });
});
