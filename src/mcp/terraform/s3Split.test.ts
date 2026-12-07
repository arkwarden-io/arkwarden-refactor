import { describe, expect, it } from "vitest";
import { parseProvidersSchema } from "#app/mcp/providerSchema";
import {
  findS3SplitSites,
  S3_SPLIT_TARGETS,
  type S3SchemaLookup,
  s3SplitHint,
  s3SplitToConcerns,
} from "#app/mcp/terraform/s3Split";

/**
 * A stand-in for the INSTALLED provider. `deprecated` is what a post-split major
 * reports; `declared` is everything the provider knows about, so an argument in
 * neither set is one the provider has REMOVED.
 */
const schema = (deprecated: string[], extraDeclared: string[] = []): S3SchemaLookup => {
  const declared = new Set([...deprecated, ...extraDeclared, "bucket", "tags", "force_destroy"]);
  return () => ({ declared, deprecated: new Set(deprecated) });
};

/** every argument the v4 split moved, as the installed provider would report it. */
const postSplit = schema([...S3_SPLIT_TARGETS.keys()]);
/** provider v3: the same arguments exist and none of them are deprecated. */
const preSplit = schema([], [...S3_SPLIT_TARGETS.keys()]);

const bucket = (body: string) => `resource "aws_s3_bucket" "data" {\n  bucket = "b"\n${body}\n}\n`;

describe("findS3SplitSites", () => {
  it("finds a deprecated nested block and names the resource that replaces it", () => {
    const sites = findS3SplitSites(bucket("  versioning {\n    enabled = true\n  }"), postSplit);
    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatchObject({
      resourceName: "data",
      argument: "versioning",
      replacement: "aws_s3_bucket_versioning",
      kind: "block",
      status: "deprecated",
    });
  });

  it("finds a deprecated plain attribute", () => {
    const sites = findS3SplitSites(bucket('  acl = "private"'), postSplit);
    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatchObject({
      argument: "acl",
      replacement: "aws_s3_bucket_acl",
      kind: "attribute",
      status: "deprecated",
    });
    expect(sites[0]?.code).toBe('acl = "private"');
  });

  it("says nothing on a PRE-SPLIT provider, where this is the only correct form", () => {
    // The point of reading the installed schema rather than a rule table. On
    // provider v3 `versioning {}` is how you write it, and a finding here would
    // be telling someone to break a working configuration.
    expect(findS3SplitSites(bucket("  versioning {\n    enabled = true\n  }"), preSplit)).toEqual(
      [],
    );
    expect(findS3SplitSites(bucket('  acl = "private"'), preSplit)).toEqual([]);
  });

  it("reports an argument the provider no longer declares AT ALL as `removed`", () => {
    // A later major dropped it outright. This configuration does not merely warn
    // on plan — it cannot plan, which is a different and worse finding.
    const sites = findS3SplitSites(bucket("  versioning {\n    enabled = true\n  }"), schema([]));
    expect(sites[0]?.status).toBe("removed");
  });

  it("makes NO claim when the provider schema is unavailable", () => {
    expect(findS3SplitSites(bucket('  acl = "private"'), () => null)).toEqual([]);
  });

  it("ignores arguments that survived the split", () => {
    const sites = findS3SplitSites(
      bucket('  force_destroy = true\n  tags = {\n    Env = "dev"\n  }'),
      postSplit,
    );
    expect(sites).toEqual([]);
  });

  it("is not fooled by `policy = jsonencode({…})`, which is an attribute not a block", () => {
    // `policy` is in the block-keyword alternation because the same name can be
    // either; a brace-following-the-name match would report this twice.
    const sites = findS3SplitSites(
      bucket('  policy = jsonencode({\n    Version = "2012-10-17"\n  })'),
      postSplit,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0]?.kind).toBe("attribute");
  });

  it("only looks at aws_s3_bucket", () => {
    const other =
      'resource "aws_s3_bucket_versioning" "data" {\n  bucket = "b"\n  acl = "private"\n}\n';
    expect(findS3SplitSites(other, postSplit)).toEqual([]);
  });

  it("reports every moved argument on one bucket, in source order", () => {
    const sites = findS3SplitSites(
      bucket(
        [
          '  acl = "private"',
          "  versioning {",
          "    enabled = true",
          "  }",
          "  logging {",
          '    target_bucket = "logs"',
          "  }",
        ].join("\n"),
      ),
      postSplit,
    );
    expect(sites.map((s) => s.argument)).toEqual(["acl", "versioning", "logging"]);
    expect(sites.map((s) => s.line)).toEqual([3, 4, 7]);
  });

  it("maps both `acl` and `grant` onto the one resource that replaced them", () => {
    expect(S3_SPLIT_TARGETS.get("acl")).toBe("aws_s3_bucket_acl");
    expect(S3_SPLIT_TARGETS.get("grant")).toBe("aws_s3_bucket_acl");
  });
});

describe("s3SplitHint", () => {
  const hintFor = (body: string) => s3SplitHint(findS3SplitSites(bucket(body), postSplit)[0]!);

  it("states that this is an import, not a moved block — the whole reason it is detection-only", () => {
    const hint = hintFor("  versioning {\n    enabled = true\n  }");
    expect(hint).toContain("aws_s3_bucket_versioning");
    expect(hint).toMatch(/`import`, NOT a `moved \{\}`/);
    expect(hint).toMatch(/DESTROY/);
  });

  it("calls out object_lock_configuration's uneven split", () => {
    const hint = hintFor('  object_lock_configuration {\n    object_lock_enabled = "Enabled"\n  }');
    expect(hint).toContain("object_lock_enabled = true");
  });

  it("calls out the acl/access_control_policy import-id fork", () => {
    expect(hintFor('  acl = "private"')).toMatch(/mutually exclusive/);
  });
});

describe("s3SplitToConcerns", () => {
  it("escalates a REMOVED argument above a merely deprecated one", () => {
    const deprecated = s3SplitToConcerns(
      findS3SplitSites(bucket('  acl = "private"'), postSplit),
      "main.tf",
    );
    const removed = s3SplitToConcerns(
      findS3SplitSites(bucket('  acl = "private"'), schema([])),
      "main.tf",
    );
    expect(deprecated[0]?.severity).toBe("medium");
    expect(removed[0]?.severity).toBe("high");
    expect(removed[0]?.evidence).toMatch(/cannot plan/);
  });

  it("carries the offending line as a snippet, so a reader sees code not a line number", () => {
    const [concern] = s3SplitToConcerns(
      findS3SplitSites(bucket('  acl = "private"'), postSplit),
      "env/dev/main.tf",
    );
    expect(concern?.code_snippet).toBe('acl = "private"');
    expect(concern?.location).toEqual({ file: "env/dev/main.tf", line: 3 });
    expect(concern?.rule_id).toBe("arkwarden:deprecated-s3-bucket-argument");
  });
});

describe("the provider schema is the source of truth", () => {
  /**
   * Pinned against the real shape of `terraform providers schema -json`, captured
   * from hashicorp/aws 5.x. Two things here are easy to get wrong and both are
   * load-bearing: an ATTRIBUTE carries `deprecated` directly while a BLOCK carries
   * it one level down inside `block`, and a deprecated COMPUTED-ONLY attribute is
   * a value the provider returns rather than an argument anyone wrote.
   */
  const raw = JSON.stringify({
    provider_schemas: {
      "registry.terraform.io/hashicorp/aws": {
        resource_schemas: {
          aws_s3_bucket: {
            block: {
              attributes: {
                bucket: { type: "string", optional: true },
                acl: { type: "string", deprecated: true, optional: true, computed: true },
                website_endpoint: { type: "string", deprecated: true, computed: true },
              },
              block_types: {
                versioning: { nesting_mode: "list", block: { deprecated: true } },
                timeouts: { nesting_mode: "single", block: {} },
              },
            },
          },
        },
      },
    },
  });

  it("reads deprecation from both spellings and drops the computed-only one", () => {
    const s3 = parseProvidersSchema(raw).get("aws_s3_bucket");
    expect([...(s3?.deprecated ?? [])].sort()).toEqual(["acl", "versioning"]);
    // present as an attribute, but not something a configuration can set —
    // reporting it would ask someone to fix a line they never wrote.
    expect(s3?.attributes.has("website_endpoint")).toBe(true);
    expect(s3?.deprecated.has("website_endpoint")).toBe(false);
    expect(s3?.deprecated.has("timeouts")).toBe(false);
  });

  it("fires end-to-end off that parsed schema", () => {
    const s3 = parseProvidersSchema(raw).get("aws_s3_bucket");
    const lookup: S3SchemaLookup = () => ({
      declared: new Set([...(s3?.attributes ?? []), ...(s3?.blocks ?? [])]),
      deprecated: s3?.deprecated ?? new Set(),
    });
    const sites = findS3SplitSites(
      bucket('  acl = "private"\n  versioning {\n    enabled = true\n  }'),
      lookup,
    );
    expect(sites.map((x) => x.argument)).toEqual(["acl", "versioning"]);
    expect(sites.every((x) => x.status === "deprecated")).toBe(true);
  });
  it("quotes a hostile bucket label as a code span in the evidence and the hint", () => {
    const hcl = `resource "aws_s3_bucket" "d\`@octocat [a](http://e.example)" {
  bucket = "b"
  versioning {
    enabled = true
  }
}
`;
    const [c] = s3SplitToConcerns(findS3SplitSites(hcl, postSplit), "main.tf");
    expect(c?.evidence).toContain("`aws_s3_bucket.d @octocat [a](http://e.example)`");
    expect(c?.remediation_hint).toContain("`aws_s3_bucket.d @octocat [a](http://e.example)`");
    expect(`${c?.evidence}${c?.remediation_hint}`).not.toContain("d`@");
  });
});
