/**
 * O4 — the keys-free claim, executed.
 *
 * Two halves, and they fail in different ways. The STATIC proof must not
 * consult credentials at all: it is the product's floor, the thing that works
 * in a customer CI with no cloud access, and if it ever started reading the
 * environment the failure would be invisible on any machine that has keys. The
 * PLAN oracles may run terraform, but must hand it an environment with none —
 * otherwise "the oracle passed" means something different on a developer box
 * than it does in CI.
 */

import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadFixtures } from "./contract.ts";
import { cloudCredentialsIn, withoutCloudCredentials } from "./credentials.ts";
import { runStatic } from "./runner.ts";

const FIXTURES = join(import.meta.dirname, "..", "fixtures");

/** credentials of every shape the product recognises: a prefix match, an exact
 *  name, and a non-AWS provider — so this is not just an `AWS_` test. */
const PLANTED = {
  AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
  AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  AWS_SESSION_TOKEN: "session",
  GOOGLE_APPLICATION_CREDENTIALS: "/tmp/creds.json",
  ARM_CLIENT_SECRET: "azure-secret",
} as const;

const planted: string[] = [];
function plantCredentials(): void {
  for (const [k, v] of Object.entries(PLANTED)) {
    if (process.env[k] === undefined) planted.push(k);
    process.env[k] = v;
  }
}

afterEach(() => {
  for (const k of planted) delete process.env[k];
  planted.length = 0;
});

describe("O4 — the static proof is keys-free", () => {
  it("reaches identical verdicts with and without cloud credentials in the environment", () => {
    // The assertion is EQUALITY of the two runs, not that the second one
    // passes. A proof that read credentials could still pass; what it could not
    // do is produce the same answer when they appear out of nowhere.
    const fixtures = loadFixtures(FIXTURES, { planOracle: false }).filter((f) => f.after);
    expect(fixtures.length).toBeGreaterThan(0);

    const clean = fixtures.map((f) => {
      const r = runStatic(f.before, f.after ?? []);
      return `${f.name}: ${r.verdict} | ${r.reasons.join(" | ")}`;
    });

    plantCredentials();
    const dirty = fixtures.map((f) => {
      const r = runStatic(f.before, f.after ?? []);
      return `${f.name}: ${r.verdict} | ${r.reasons.join(" | ")}`;
    });

    expect(dirty).toEqual(clean);
  });
});

describe("O4 — the plan oracles hand terraform no credentials", () => {
  it("strips every credential the product itself would forward", () => {
    plantCredentials();
    // the definition of "credential" is taken from `collectCloudCredentials`,
    // the function the plan tool uses to decide what to forward — so a new
    // credential namespace added there is stripped here without a second list
    // to remember.
    const stripped = withoutCloudCredentials(process.env);
    expect(cloudCredentialsIn(stripped)).toEqual([]);
    for (const name of Object.keys(PLANTED)) expect(stripped[name]).toBeUndefined();
  });

  it("leaves the rest of the environment intact", () => {
    // over-stripping would be its own failure: TF_PLUGIN_CACHE_DIR and PATH
    // decide whether terraform can run at all.
    plantCredentials();
    process.env.INFRAWEAVER_O4_CANARY = "keep-me";
    try {
      const stripped = withoutCloudCredentials(process.env);
      expect(stripped.INFRAWEAVER_O4_CANARY).toBe("keep-me");
      expect(stripped.PATH ?? stripped.Path).toBeDefined();
    } finally {
      delete process.env.INFRAWEAVER_O4_CANARY;
    }
  });

  it("is a no-op when the environment is already clean — the CI case", () => {
    const before = { PATH: "/usr/bin", TF_IN_AUTOMATION: "1" };
    expect(withoutCloudCredentials(before)).toEqual(before);
  });
});
