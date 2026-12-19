// SPDX-License-Identifier: AGPL-3.0-only
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { WIRE_LIMITS } from "@arkwarden/report-contract/limits";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lockedProvidersOf, runProvidersOf } from "#app/utils/cloud/runProviders";

const LOCK = (entries: [string, string][]) =>
  `# This file is maintained automatically by "terraform init".\n\n${entries
    .map(
      ([source, version]) => `provider "${source}" {
  version     = "${version}"
  constraints = "~> ${version.split(".")[0]}.0"
  hashes = [
    "h1:abcdef=",
    "zh:0123456789",
  ]
}
`,
    )
    .join("\n")}`;

let root: string;
const put = (rel: string, text: string) => {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "run-providers-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("lockedProvidersOf", () => {
  it("reads the locked version and the address as written, not the constraint", () => {
    expect(
      lockedProvidersOf(
        LOCK([
          ["registry.terraform.io/hashicorp/aws", "6.74.0"],
          ["registry.opentofu.org/hashicorp/azurerm", "5.15.0"],
        ]),
      ),
    ).toEqual([
      { source: "registry.terraform.io/hashicorp/aws", version: "6.74.0" },
      { source: "registry.opentofu.org/hashicorp/azurerm", version: "5.15.0" },
    ]);
  });

  it("ignores a commented-out entry", () => {
    const text = `# provider "registry.terraform.io/hashicorp/old" {\n#   version = "1.0.0"\n# }\n${LOCK([["registry.terraform.io/hashicorp/aws", "6.0.0"]])}`;
    expect(lockedProvidersOf(text)).toEqual([
      { source: "registry.terraform.io/hashicorp/aws", version: "6.0.0" },
    ]);
  });

  it("yields nothing for text that is not a lock file, and skips an entry with no version", () => {
    expect(lockedProvidersOf("this is { not hcl")).toEqual([]);
    expect(lockedProvidersOf("")).toEqual([]);
    expect(lockedProvidersOf('provider "registry.terraform.io/hashicorp/aws" {\n}\n')).toEqual([]);
  });
});

describe("runProvidersOf", () => {
  it("reads a root's lock file", () => {
    put(".terraform.lock.hcl", LOCK([["registry.terraform.io/hashicorp/aws", "6.74.0"]]));
    expect(runProvidersOf(root)).toEqual([
      { source: "registry.terraform.io/hashicorp/aws", version: "6.74.0" },
    ]);
  });

  it("is undefined when no root has a lock file", () => {
    put("main.tf", 'resource "aws_s3_bucket" "b" {}\n');
    expect(runProvidersOf(root)).toBeUndefined();
  });

  it("is undefined, and does not throw, for a missing directory", () => {
    expect(runProvidersOf(join(root, "nope"))).toBeUndefined();
  });

  it("leaves a malformed lock file out and still reads the others", () => {
    put(
      "bad/.terraform.lock.hcl",
      'provider "registry.terraform.io/hashicorp/aws" {\n  version = ',
    );
    put("good/.terraform.lock.hcl", LOCK([["registry.terraform.io/hashicorp/random", "3.7.0"]]));
    expect(runProvidersOf(root)).toEqual([
      { source: "registry.terraform.io/hashicorp/random", version: "3.7.0" },
    ]);
  });

  it("drops an entry whose address is not a registry address", () => {
    put(".terraform.lock.hcl", LOCK([["not-an-address", "1.0.0"]]));
    expect(runProvidersOf(root)).toBeUndefined();
  });

  it("merges several roots, de-duplicates source and version, and sorts", () => {
    put(
      "infra/prod/.terraform.lock.hcl",
      LOCK([
        ["registry.terraform.io/hashicorp/aws", "6.74.0"],
        ["registry.terraform.io/hashicorp/azurerm", "5.15.0"],
      ]),
    );
    put(
      "infra/dev/.terraform.lock.hcl",
      LOCK([
        ["registry.terraform.io/hashicorp/aws", "6.74.0"],
        ["registry.terraform.io/hashicorp/aws", "6.2.0"],
      ]),
    );
    expect(runProvidersOf(root)).toEqual([
      { source: "registry.terraform.io/hashicorp/aws", version: "6.2.0" },
      { source: "registry.terraform.io/hashicorp/aws", version: "6.74.0" },
      { source: "registry.terraform.io/hashicorp/azurerm", version: "5.15.0" },
    ]);
  });

  it("caps the list at the contract's limit, keeping the first in sort order", () => {
    const entries: [string, string][] = Array.from(
      { length: WIRE_LIMITS.run_providers + 10 },
      (_, i) => [`registry.terraform.io/acme/p${String(i).padStart(3, "0")}`, "1.0.0"],
    );
    put(".terraform.lock.hcl", LOCK(entries));
    const providers = runProvidersOf(root);
    expect(providers).toHaveLength(WIRE_LIMITS.run_providers);
    expect(providers?.[0]?.source).toBe("registry.terraform.io/acme/p000");
  });

  it("skips .terraform and node_modules", () => {
    put(".terraform/modules/x/.terraform.lock.hcl", LOCK([["registry.terraform.io/a/b", "1.0.0"]]));
    put("node_modules/pkg/.terraform.lock.hcl", LOCK([["registry.terraform.io/c/d", "1.0.0"]]));
    expect(runProvidersOf(root)).toBeUndefined();
  });

  it("does not follow a symlinked lock file or directory", () => {
    const outside = mkdtempSync(join(tmpdir(), "run-providers-out-"));
    try {
      writeFileSync(
        join(outside, ".terraform.lock.hcl"),
        LOCK([["registry.terraform.io/hashicorp/aws", "6.74.0"]]),
      );
      symlinkSync(join(outside, ".terraform.lock.hcl"), join(root, ".terraform.lock.hcl"));
      symlinkSync(outside, join(root, "linked"));
      expect(runProvidersOf(root)).toBeUndefined();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("skips a lock file over the size limit", () => {
    put(
      ".terraform.lock.hcl",
      `${LOCK([["registry.terraform.io/hashicorp/aws", "6.74.0"]])}${"#".repeat(300 * 1024)}`,
    );
    expect(runProvidersOf(root)).toBeUndefined();
  });
});
