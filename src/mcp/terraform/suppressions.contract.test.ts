/**
 * Contract (engine side): the engine must honour `.infraweaver.yml` exactly as the
 * Cloud UI authors it. This parses THIS repo's copy of the fixture
 * `contracts/cloud-suppressions.infraweaver.yml` — the exact output of infraweaver-ui's
 * `policyToYaml` — and runs it through the real suppression pipeline, asserting the
 * suppression a user authored in Cloud actually silences the matching finding (and,
 * crucially, that an expired or out-of-scope one does NOT).
 *
 * The UI pins its own copy from the other side
 * (infraweaver-ui/tests/suppression-yaml.test.ts). Together they make the format seam
 * loud: if the UI serializer or this parser drifts, one of the two tests fails
 * instead of a user's suppression silently failing their PR. See contracts/README.md
 * for why the fixture is committed in both repos.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applySuppressions,
  parseSuppressionPolicy,
} from "#app/mcp/terraform/suppressions";
import type { Concern } from "#app/mcp/terraform/types";

const HERE = dirname(fileURLToPath(import.meta.url));
// This repo's own copy — always present, so this guard is a real gate in isolated CI.
const FIXTURE = resolve(
  HERE,
  "../../../contracts/cloud-suppressions.infraweaver.yml",
);
// The Cloud UI's copy, only when it's checked out as a sibling (local dev).
const SIBLING_FIXTURE = resolve(
  HERE,
  "../../../../infraweaver-ui/contracts/cloud-suppressions.infraweaver.yml",
);
const CLOUD_AUTHORED_YAML = readFileSync(FIXTURE, "utf8");

// Fixed clock: after the first policy's expiry (2027-01-01) is still active, and the
// second policy's expiry (2020-01-01) is long past.
const NOW = new Date("2026-06-16T12:00:00Z");

function concern(overrides: Partial<Concern> = {}): Concern {
  return {
    id: "abc123def456",
    source: "trivy",
    rule_id: "trivy:AVD-AWS-0088",
    severity: "high",
    category: "security",
    evidence: "S3 bucket is not encrypted",
    location: { file: "modules/legacy/s3.tf", line: 12 },
    remediation_hint: null,
    ...overrides,
  };
}

function apply(concerns: Concern[]) {
  const { suppressions } = parseSuppressionPolicy(CLOUD_AUTHORED_YAML, "yaml");
  // readFile stub → no inline directives; we only exercise the Cloud policy path.
  return applySuppressions(concerns, {
    policy: suppressions,
    cwd: "/repo",
    now: NOW,
    readFile: () => null,
  });
}

describe("Cloud-authored .infraweaver.yml → engine contract", () => {
  it("parses every entry the UI emitted, with no warnings", () => {
    const { suppressions, warnings } = parseSuppressionPolicy(
      CLOUD_AUTHORED_YAML,
      "yaml",
    );
    // If the UI's serialization drifts (indent, key names, quoting), the parser would
    // silently drop entries — this catches that before it reaches a user's scan.
    expect(warnings).toEqual([]);
    expect(suppressions).toHaveLength(3);
    expect(suppressions.map((s) => s.rule)).toEqual([
      "trivy:AVD-AWS-0088",
      "CKV_AWS_18",
      "checkov:CKV_AWS_21",
    ]);
  });

  it("silences an active, in-scope finding the user suppressed in Cloud", () => {
    const [c] = apply([concern()]);
    expect(c?.suppression).toBeDefined();
    expect(c?.suppression?.source).toBe("policy");
    expect(c?.suppression?.reason).toBe(
      "encryption handled by the platform KMS default",
    );
  });

  it("does NOT silence the same rule outside the policy's path scope", () => {
    const [c] = apply([
      concern({ location: { file: "modules/prod/s3.tf", line: 12 } }),
    ]);
    expect(c?.suppression).toBeUndefined();
  });

  it("does NOT silence a finding whose suppression has expired", () => {
    const [c] = apply([
      concern({
        source: "checkov",
        rule_id: "checkov:CKV_AWS_18",
        location: { file: "modules/legacy/logs.tf", line: 3 },
      }),
    ]);
    expect(c?.suppression).toBeUndefined();
  });

  it("silences an active, unscoped (all-paths) policy entry", () => {
    const [c] = apply([
      concern({
        source: "checkov",
        rule_id: "checkov:CKV_AWS_21",
        location: { file: "anywhere/main.tf", line: 1 },
      }),
    ]);
    expect(c?.suppression).toBeDefined();
    expect(c?.suppression?.reason).toBe(
      "versioning intentionally disabled for ephemeral state",
    );
  });
});

// The fixture is committed in BOTH repos so each side's contract test is a real gate
// in its own isolated CI (see contracts/README.md). Two copies can diverge, so when
// the Cloud UI is checked out as a sibling — local dev, the only place this format is
// actually edited — assert the copies are byte-identical. Skips in isolated CI, with
// the marker below so a skipped run isn't mistaken for a passing guarantee.
const siblingPresent = existsSync(SIBLING_FIXTURE);
const norm = (s: string) => s.replaceAll("\r\n", "\n").trimEnd();

describe.skipIf(!siblingPresent)("cross-repo fixture copies", () => {
  it("this repo's fixture is byte-identical to the Cloud UI's copy", () => {
    expect(
      norm(readFileSync(SIBLING_FIXTURE, "utf8")),
      "contracts/cloud-suppressions.infraweaver.yml differs between infraweaver-action and " +
        "infraweaver-ui — regenerate from policyToYaml and copy it to both repos.",
    ).toBe(norm(CLOUD_AUTHORED_YAML));
  });
});

describe("cross-repo fixture drift guard", () => {
  it(
    siblingPresent
      ? "ran against the sibling infraweaver-ui checkout"
      : "skipped (no ../infraweaver-ui sibling)",
    () => {
      expect(typeof siblingPresent).toBe("boolean");
    },
  );
});
