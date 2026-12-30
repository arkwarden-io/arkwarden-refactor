/**
 * `terraform/planBundle.ts` — the redacted plans one credentials job hands to the jobs that hold none.
 */

import { REDACTED } from "@arkwarden/core/planRedact";
import { describe, expect, it } from "vitest";
import {
  buildPlanBundle,
  bundleBindingProblem,
  bundleRootFacts,
  parsePlanBundle,
  serializePlanBundle,
} from "#app/mcp/terraform/planBundle";

const SHA = "a".repeat(40);
const FINGERPRINT = "b".repeat(64);
const SECRET = "canary-bundle-secret";

const planJson = (changes: unknown[] = []) =>
  JSON.stringify({
    format_version: "1.2",
    terraform_version: "1.9.8",
    resource_changes: changes,
  });

const replaceBucket = {
  address: "aws_s3_bucket.data",
  mode: "managed",
  type: "aws_s3_bucket",
  name: "data",
  change: {
    actions: ["delete", "create"],
    before: { bucket: "old" },
    after: { bucket: "new" },
    before_sensitive: {},
    after_sensitive: {},
    after_unknown: {},
  },
};

describe("buildPlanBundle", () => {
  it("redacts every root's plan before it is stored, and records the tree it was taken of", () => {
    const leaky = JSON.stringify({
      format_version: "1.2",
      resource_changes: [
        {
          address: "aws_db_instance.db",
          mode: "managed",
          type: "aws_db_instance",
          name: "db",
          change: {
            actions: ["update"],
            before: { password: SECRET },
            after: { password: SECRET },
            before_sensitive: { password: true },
            after_sensitive: { password: true },
          },
        },
      ],
    });
    const bundle = buildPlanBundle({
      sha: SHA,
      fingerprint: FINGERPRINT,
      roots: [{ dir: ".", stable: true, showJson: leaky }],
    });
    expect(bundle.sha).toBe(SHA);
    expect(bundle.fingerprint).toBe(FINGERPRINT);
    expect(serializePlanBundle(bundle)).not.toContain(SECRET);
    expect(serializePlanBundle(bundle)).toContain(REDACTED);
  });

  it("refuses a document that is not terraform show -json output", () => {
    expect(() =>
      buildPlanBundle({
        sha: SHA,
        fingerprint: FINGERPRINT,
        roots: [{ dir: ".", stable: true, showJson: "{}" }],
      }),
    ).toThrow(/not a Terraform plan/);
    expect(() =>
      buildPlanBundle({
        sha: SHA,
        fingerprint: FINGERPRINT,
        roots: [{ dir: ".", stable: true, showJson: "not json" }],
      }),
    ).toThrow();
  });

  it("refuses a bundle of no roots: nothing was planned, so nothing can be attested", () => {
    expect(() => buildPlanBundle({ sha: SHA, fingerprint: FINGERPRINT, roots: [] })).toThrow(
      /no roots/,
    );
  });
});

describe("parsePlanBundle", () => {
  const good = () =>
    serializePlanBundle(
      buildPlanBundle({
        sha: SHA,
        fingerprint: FINGERPRINT,
        roots: [
          { dir: ".", stable: true, showJson: planJson([replaceBucket]) },
          { dir: "env/prod", stable: false, stabilityReason: "differs", showJson: planJson() },
        ],
      }),
    );

  it("reads back what was written", () => {
    const bundle = parsePlanBundle(good());
    expect(bundle.roots.map((r) => r.dir)).toEqual([".", "env/prod"]);
    expect(bundle.roots[1]?.stable).toBe(false);
    expect(bundle.roots[1]?.stabilityReason).toBe("differs");
  });

  it("refuses a plan that was never redacted, so a raw plan cannot enter a job through a bundle", () => {
    const doc = JSON.parse(good());
    doc.roots[0].plan = JSON.parse(planJson([replaceBucket]));
    expect(() => parsePlanBundle(JSON.stringify(doc))).toThrow(/not redacted/);
  });

  it.each([
    ["not JSON", "nope"],
    ["an array", "[]"],
    ["an unknown version", JSON.stringify({ ...JSON.parse(good()), version: 2 })],
    ["no sha", JSON.stringify({ ...JSON.parse(good()), sha: "" })],
    ["a sha that is not a commit id", JSON.stringify({ ...JSON.parse(good()), sha: "main" })],
    ["no fingerprint", JSON.stringify({ ...JSON.parse(good()), fingerprint: 3 })],
    ["no roots", JSON.stringify({ ...JSON.parse(good()), roots: [] })],
  ])("refuses a bundle with %s", (_name, raw) => {
    expect(() => parsePlanBundle(raw)).toThrow();
  });

  it("refuses a root whose stability is not stated", () => {
    const doc = JSON.parse(good());
    delete doc.roots[0].stable;
    expect(() => parsePlanBundle(JSON.stringify(doc))).toThrow(/stable/);
  });
});

describe("bundleBindingProblem", () => {
  const bundle = buildPlanBundle({
    sha: SHA,
    fingerprint: FINGERPRINT,
    roots: [{ dir: ".", stable: true, showJson: planJson() }],
  });

  it("accepts a bundle for exactly this commit and tree", () => {
    expect(bundleBindingProblem(bundle, { sha: SHA, fingerprint: FINGERPRINT })).toBeUndefined();
  });

  it("names a different commit", () => {
    expect(bundleBindingProblem(bundle, { sha: "c".repeat(40), fingerprint: FINGERPRINT })).toMatch(
      /commit/,
    );
  });

  it("names a tree edited since the plan, even at the same commit", () => {
    expect(bundleBindingProblem(bundle, { sha: SHA, fingerprint: "d".repeat(64) })).toMatch(/tree/);
  });

  it("never binds to a working tree that has no fingerprint", () => {
    expect(
      bundleBindingProblem(bundle, { sha: SHA, fingerprint: "unfingerprintable:123" }),
    ).toMatch(/tree/);
  });
});

describe("bundleRootFacts", () => {
  it("gives the summary and the create/delete pairing the plan tool records", () => {
    const bundle = buildPlanBundle({
      sha: SHA,
      fingerprint: FINGERPRINT,
      roots: [{ dir: ".", stable: true, showJson: planJson([replaceBucket]) }],
    });
    const facts = bundleRootFacts(bundle.roots[0]!);
    expect(facts.summary.destroy).toBe(1);
    expect(facts.summary.destructive[0]?.address).toBe("aws_s3_bucket.data");
    expect(facts.stable).toBe(true);
    expect(facts.pairs.moves).toEqual([]);
  });
});

describe("buildPlanBundle — the job's credentials", () => {
  const SECRET_VALUE = "dummy-marker-secret-value";
  const build = (value: string) => () =>
    buildPlanBundle({
      sha: SHA,
      fingerprint: FINGERPRINT,
      credentials: { AWS_SECRET_ACCESS_KEY: SECRET_VALUE, AWS_REGION: "eu-west-2" },
      roots: [
        {
          dir: ".",
          stable: true,
          showJson: JSON.stringify({
            format_version: "1.2",
            planned_values: { outputs: { d: { sensitive: false, value } } },
          }),
        },
      ],
    });

  it("refuses a plan holding a credential, plain or in base64, without quoting it", () => {
    const environ = `PATH=/bin\0AWS_SECRET_ACCESS_KEY=${SECRET_VALUE}\0`;
    for (const value of [environ, Buffer.from(environ).toString("base64")]) {
      expect(build(value)).toThrow(/AWS_SECRET_ACCESS_KEY/);
      expect(build(value)).not.toThrow(new RegExp(SECRET_VALUE));
    }
  });

  it("accepts the name and ARN of a secret, which are not the secret", () => {
    for (const name of ["TF_VAR_db_secret_name", "TF_VAR_db_secret_arn", "TF_VAR_secret_id"]) {
      const credentials = { [name]: SECRET_VALUE };
      const roots = [
        {
          dir: ".",
          stable: true,
          showJson: JSON.stringify({ format_version: "1.2", variables: { a: SECRET_VALUE } }),
        },
      ];
      expect(() =>
        buildPlanBundle({ sha: SHA, fingerprint: FINGERPRINT, credentials, roots }),
      ).not.toThrow();
    }
  });

  it("accepts a plan holding only settings that are not secrets", () => {
    expect(build("eu-west-2")).not.toThrow();
  });
});
