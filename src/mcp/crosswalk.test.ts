import { createHash } from "node:crypto";
import { CROSSWALK_THEMES } from "@arkwarden/crosswalk/themes";
import { describe, expect, it } from "vitest";
import {
  assertCrosswalkIntegrity,
  buildCrosswalkReport,
  CROSSWALK_DIGEST,
  canonicalCrosswalkPayload,
  controlMatchTokens,
  crosswalkDigest,
  hubControlsForThemes,
  mapConcernToControls,
  packControlsForConcern,
  packControlsForThemes,
  requiredControlViolations,
  THEME_TO_NIST,
} from "#app/mcp/crosswalk";
import { EXPECTED_CROSSWALK_DIGEST } from "#app/mcp/crosswalk-digest";
import { canEmbedControlText, FRAMEWORKS } from "#app/mcp/frameworks";
import type { ToolContext } from "#app/mcp/server";
import { ComplianceCrosswalkTool } from "#app/mcp/terraform/tools/crosswalk";
import type { Concern } from "#app/mcp/terraform/types";

function concern(partial: Partial<Concern> = {}): Concern {
  return {
    id: partial.id ?? "id1",
    source: partial.source ?? "trivy",
    rule_id: partial.rule_id ?? "trivy:AVD-AWS-0088",
    severity: partial.severity ?? "low",
    category: partial.category ?? "security",
    evidence: partial.evidence ?? "S3 bucket does not have server-side encryption enabled",
    location: partial.location ?? { file: "main.tf", line: 1 },
    remediation_hint: null,
    ...partial,
  };
}

describe("mapConcernToControls", () => {
  it("pins a theme-locked rule to its own theme, whatever words its evidence uses", () => {
    // The v4 `aws_s3_bucket` split has to quote the argument it is about, and
    // several of those argument names are other themes' signal words. Left to
    // prose matching, "`logging` is deprecated" — a statement about WHERE the
    // argument lives, with the logging still configured — would light a failed
    // audit-logging control in front of an assessor. Mis-attributing a control
    // claim is worse than citing nothing.
    for (const argument of [
      "logging",
      "policy",
      "versioning",
      "server_side_encryption_configuration",
    ]) {
      const { themes } = mapConcernToControls({
        rule_id: "arkwarden:deprecated-s3-bucket-argument",
        evidence: `aws_s3_bucket.data: \`${argument}\` is marked deprecated by the INSTALLED AWS provider`,
      });
      expect(themes, argument).toEqual(["patch-currency"]);
    }
  });

  it("leaves an unlocked rule matching on prose, as every normalised finding does", () => {
    // the same words, from a scanner whose rule id says nothing — here the prose
    // IS the only signal, and matching it is the right behaviour.
    const { themes } = mapConcernToControls({
      rule_id: "trivy:AVD-AWS-0089",
      evidence: "S3 bucket has logging disabled",
    });
    expect(themes).toContain("logging-audit");
  });

  it("maps an encryption concern to encryption controls", () => {
    const { themes, controls } = mapConcernToControls({
      rule_id: "trivy:AVD-AWS-0088",
      evidence: "S3 bucket does not have server-side encryption enabled",
    });
    expect(themes).toContain("encryption-at-rest");
    expect(controls.some((c) => c.framework === "CIS Controls v8")).toBe(true);
    expect(controls.some((c) => c.framework === "NHS DSPT")).toBe(true);
  });

  it("maps a public-access concern to firewall/network controls", () => {
    const { themes, controls } = mapConcernToControls({
      rule_id: "checkov:CKV_AWS_260",
      evidence: "Security group allows ingress from 0.0.0.0/0 to port 22",
    });
    expect(themes).toContain("public-exposure");
    expect(controls.some((c) => c.framework === "Cyber Essentials")).toBe(true);
  });

  it("dedupes identical control refs across matched themes", () => {
    // matches both encryption-in-transit (tls) and public-exposure (public)
    const { controls } = mapConcernToControls({
      rule_id: "x",
      evidence: "public endpoint without TLS",
    });
    const keys = controls.map((c) => `${c.framework}|${c.control}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("returns empty for an unmappable concern (honest, not forced)", () => {
    const { themes, controls } = mapConcernToControls({
      rule_id: "terraform-fmt:format",
      evidence: "file is not canonically formatted",
    });
    expect(themes).toEqual([]);
    expect(controls).toEqual([]);
  });

  it("maps a style finding to nothing, even when its evidence quotes exposure", () => {
    const literal = {
      rule_id: "arkwarden:repeated-literal",
      evidence: 'the literal `"0.0.0.0/0"` is written 21 times in the repository root',
    };
    expect(mapConcernToControls({ ...literal, category: "style" })).toEqual({
      themes: [],
      controls: [],
    });
    // the same words on a security finding still match
    expect(mapConcernToControls({ ...literal, category: "security" }).themes).not.toEqual([]);
  });
});

describe("buildCrosswalkReport", () => {
  it("builds per-concern entries, a by-framework index, and an unmapped list", () => {
    const report = buildCrosswalkReport([
      { id: "aaa", rule_id: "trivy:AVD-AWS-0088", evidence: "bucket not encrypted at rest" },
      { id: "bbb", rule_id: "terraform-fmt:format", evidence: "not formatted" },
    ]);
    expect(report.entries.map((e) => e.concern_id)).toEqual(["aaa"]);
    expect(report.unmapped_concern_ids).toEqual(["bbb"]);
    expect(Object.keys(report.by_framework).length).toBeGreaterThan(0);
    // version + review date are carried for reproducibility.
    expect(report.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(report.reviewed).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("by_framework controls are deduped and sorted", () => {
    const report = buildCrosswalkReport([
      { id: "a", rule_id: "r1", evidence: "encrypt at rest" },
      { id: "b", rule_id: "r2", evidence: "encryption kms missing" },
    ]);
    for (const controls of Object.values(report.by_framework)) {
      const ids = controls.map((c) => c.control);
      expect(new Set(ids).size).toBe(ids.length);
      expect([...ids]).toEqual([...ids].sort());
    }
  });

  it("is deterministic for the same input", () => {
    const input = [{ id: "a", rule_id: "r", evidence: "public ingress without encryption" }];
    expect(buildCrosswalkReport(input)).toEqual(buildCrosswalkReport(input));
  });
});

describe("packControlsForConcern", () => {
  it("maps an encryption concern to the pack's encryption control ids (CE/ISO/NCSC)", () => {
    const ids = packControlsForConcern({
      rule_id: "trivy:AVD-AWS-0088",
      evidence: "S3 bucket does not have server-side encryption enabled",
    });
    expect(ids).toEqual(expect.arrayContaining(["A2.1", "A.8.24", "P2"]));
    // engine control NAMES never leak onto the wire (the C1 fix).
    expect(ids).not.toContain("Secure Configuration");
  });

  it("maps a public-ingress concern to the boundary/exposure control ids", () => {
    const ids = packControlsForConcern({
      rule_id: "checkov:CKV_AWS_260",
      evidence: "Security group allows ingress from 0.0.0.0/0 to port 22",
    });
    expect(ids).toEqual(expect.arrayContaining(["A1.1", "A1.2", "A.8.20", "P5"]));
  });

  it("is empty and deduped/sorted — honest, never forced", () => {
    expect(packControlsForConcern({ rule_id: "fmt", evidence: "not formatted" })).toEqual([]);
    const ids = packControlsForConcern({ rule_id: "x", evidence: "encryption kms at rest" });
    expect([...ids]).toEqual([...ids].sort());
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("controlMatchTokens", () => {
  it("exposes framework, control, framework|control, title and theme tokens (lower-cased)", () => {
    const tokens = controlMatchTokens({
      rule_id: "checkov:CKV_AWS_260",
      evidence: "Security group allows ingress from 0.0.0.0/0 to port 22",
    });
    expect(tokens).toContain("public-exposure"); // theme
    expect(tokens).toContain("cyber essentials"); // framework, lower-cased
    expect(tokens.every((t) => t === t.toLowerCase())).toBe(true);
  });

  it("includes the Cloud pack control ids so a dashboard required-control gates CI", () => {
    const tokens = controlMatchTokens({
      rule_id: "trivy:AVD-AWS-0088",
      evidence: "S3 bucket does not have server-side encryption enabled",
    });
    expect(tokens).toContain("a2.1"); // pack id, lower-cased
  });
});

describe("requiredControlViolations by Cloud pack id", () => {
  it("flags an open finding whose pack id the org marked required (any severity)", () => {
    // The Cloud sends pack ids (e.g. 'A2.1') as required controls via run-context.
    const enc = concern({ severity: "low" });
    expect(requiredControlViolations([enc], ["A2.1"])).toHaveLength(1);
    expect(requiredControlViolations([enc], ["a2.1"])).toHaveLength(1); // case-insensitive
  });
});

describe("requiredControlViolations", () => {
  it("flags an open finding mapping to a required THEME regardless of severity", () => {
    const enc = concern({ severity: "low" }); // encryption-at-rest, only low severity
    expect(requiredControlViolations([enc], ["encryption-at-rest"])).toHaveLength(1);
  });

  it("matches by FRAMEWORK name (a whole framework declared required)", () => {
    const pub = concern({
      rule_id: "checkov:CKV_AWS_260",
      evidence: "Security group allows ingress from 0.0.0.0/0 to port 22",
    });
    expect(requiredControlViolations([pub], ["Cyber Essentials"])).toHaveLength(1);
  });

  it("is case-insensitive and ignores blank entries", () => {
    const enc = concern();
    expect(requiredControlViolations([enc], ["  ENCRYPTION-AT-REST  ", ""])).toHaveLength(1);
  });

  it("never counts a suppressed (accepted) finding", () => {
    const enc: Concern = {
      ...concern(),
      suppression: { source: "policy", reason: "accepted", expires: null },
    };
    expect(requiredControlViolations([enc], ["encryption-at-rest"])).toHaveLength(0);
  });

  it("is empty when nothing matches or no controls are required", () => {
    const enc = concern();
    expect(requiredControlViolations([enc], ["unmatched-control"])).toHaveLength(0);
    expect(requiredControlViolations([enc], [])).toHaveLength(0);
  });
});

describe("ComplianceCrosswalkTool", () => {
  it("wraps the report in the ok envelope with the indicative-crosswalk note", async () => {
    const tool = ComplianceCrosswalkTool({} as unknown as ToolContext);
    const exec = tool.execute as (
      p: unknown,
      c: unknown,
    ) => Promise<{ content: [{ type: "text"; text: string }]; isError?: boolean }>;
    const result = await exec(
      {
        concerns: [
          { id: "a", rule_id: "trivy:AVD-AWS-0088", evidence: "bucket lacks encryption" },
          { id: "z", rule_id: "none", evidence: "completely unrelated text" },
        ],
      },
      {},
    );

    const text = result.content[0].text;
    expect(result.isError).toBeUndefined();
    expect(text).toContain("ok: true");
    expect(text).toContain("concern_id: a");
    expect(text).toContain("unmapped_concern_ids[1]: z");
    expect(text).toContain("Indicative crosswalk");
    expect(text).toContain("not an audit verdict");
  });
});

describe("crosswalk v0.2 themes (expansion)", () => {
  it("maps an MFA concern to user-access + identity controls", () => {
    const { themes, controls } = mapConcernToControls({
      rule_id: "checkov:CKV_AWS_273",
      evidence: "IAM user has console access without MFA enabled",
    });
    expect(themes).toContain("mfa-strong-auth");
    expect(controls.some((c) => c.control === "User Access Control")).toBe(true);
    expect(packControlsForConcern({ rule_id: "x", evidence: "no mfa on root user" })).toEqual(
      expect.arrayContaining(["A4.1", "P9"]),
    );
  });

  it("maps a deprecated-runtime concern to patch-currency (hub pack ids only)", () => {
    const { themes } = mapConcernToControls({
      rule_id: "tflint:terraform_deprecated_interpolation",
      evidence: "lambda uses a deprecated, end-of-life runtime",
    });
    expect(themes).toContain("patch-currency");
    // patch-currency has no honest UK pack control; the crosswalk hub gave it real
    // homes (flaw remediation / unsupported components) — and nothing else.
    expect(packControlsForConcern({ rule_id: "x", evidence: "deprecated runtime" })).toEqual([
      "B4.d",
      "CIR-6.6",
      "PR.PS-02",
      "RTS-10(4)",
      "SA-22",
      "SI-2",
    ]);
  });

  it("maps an untagged-resource concern to governance/asset controls", () => {
    const { themes, controls } = mapConcernToControls({
      rule_id: "tflint:terraform_standard_module_structure",
      evidence: "resource is not tagged with the required tags",
    });
    expect(themes).toContain("resource-governance");
    expect(controls.some((c) => c.framework === "GDS Service Standard")).toBe(true);
  });

  it("does not false-match 'tag' inside unrelated words (e.g. 'stage')", () => {
    const { themes } = mapConcernToControls({
      rule_id: "x",
      evidence: "the staging environment bucket is misconfigured",
    });
    expect(themes).not.toContain("resource-governance");
  });
});

describe("drift → change-control mapping", () => {
  it("maps every drift kind's rule token to change-control (CM-2/3/4/5 via the hub)", () => {
    for (const kind of ["modified", "deleted", "recreated", "replaced"]) {
      const { themes } = mapConcernToControls({
        rule_id: `reviewer:drift-${kind}-aws_db_instance.main`,
        evidence: "live state has drifted from the committed configuration",
      });
      expect(themes, `drift-${kind}`).toContain("change-control");
    }
  });

  it("prose 'drift' alone never matches — tflint's fmt-drift style rules stay style", () => {
    const { themes } = mapConcernToControls({
      rule_id: "terraform-fmt:unformatted",
      evidence: "file has style drift from terraform fmt canonical formatting",
    });
    expect(themes).not.toContain("change-control");
  });
});

describe("multi-language crosswalk mapping", () => {
  it("maps a Kubernetes privileged-container finding to container-hardening", () => {
    const { themes, controls } = mapConcernToControls({
      rule_id: "checkov:CKV_K8S_16",
      evidence: "Container should not be privileged (allowPrivilegeEscalation true)",
    });
    expect(themes).toContain("container-hardening");
    expect(controls.some((c) => c.framework === "Secure by Design")).toBe(true);
    // secure-configuration pack id, so the Cloud dashboard joins the verdict.
    expect(
      packControlsForConcern({
        rule_id: "checkov:CKV_K8S_16",
        evidence: "runAsNonRoot is not set on the securityContext",
      }),
    ).toContain("A2.2");
  });

  it("maps a Dockerfile 'runs as root' finding to container-hardening", () => {
    const { themes } = mapConcernToControls({
      rule_id: "trivy:DS002",
      evidence: "Specify at least 1 USER command — image is running as root",
    });
    expect(themes).toContain("container-hardening");
  });

  it("still maps a CloudFormation encryption finding via the shared encryption theme", () => {
    const { themes } = mapConcernToControls({
      rule_id: "trivy:AVD-AWS-0088",
      evidence: "S3 bucket does not have server-side encryption enabled at rest",
    });
    expect(themes).toContain("encryption-at-rest");
  });

  it("does not false-match the AWS 'root user' MFA signal for a Dockerfile root finding", () => {
    // dockerfile "run as root" must land on container-hardening, NOT mfa-strong-auth.
    const { themes } = mapConcernToControls({
      rule_id: "trivy:DS002",
      evidence: "the last USER is root — the container will run as root",
    });
    expect(themes).toContain("container-hardening");
    expect(themes).not.toContain("mfa-strong-auth");
  });
});
describe("crosswalk integrity gate (LLM04)", () => {
  it("the pinned digest matches the loaded crosswalk tables", () => {
    expect(CROSSWALK_DIGEST).toBe(EXPECTED_CROSSWALK_DIGEST);
    expect(crosswalkDigest()).toBe(EXPECTED_CROSSWALK_DIGEST);
  });

  it("the canonical payload + digest are deterministic", () => {
    expect(canonicalCrosswalkPayload()).toBe(canonicalCrosswalkPayload());
    expect(crosswalkDigest()).toBe(crosswalkDigest());
  });

  it("passes for the real digest and throws (fail-closed) on a mismatch", () => {
    expect(() => assertCrosswalkIntegrity()).not.toThrow();
    expect(() => assertCrosswalkIntegrity("0".repeat(64))).toThrow(/integrity check failed/);
    expect(() => assertCrosswalkIntegrity("0".repeat(64))).toThrow(/gen:crosswalk-digest/);
  });

  it("a poisoned control mapping changes the digest and trips the gate", () => {
    const real = canonicalCrosswalkPayload();
    // swap a real pack-control id for a bogus one — the LLM04 poisoning threat.
    const poisoned = real.replace('"A2.1"', '"A9.9"');
    expect(poisoned).not.toBe(real);
    const poisonedDigest = createHash("sha256").update(poisoned).digest("hex");
    expect(poisonedDigest).not.toBe(EXPECTED_CROSSWALK_DIGEST);
    expect(() => assertCrosswalkIntegrity(poisonedDigest)).toThrow();
  });

  it("covers the locked-theme table, so re-pointing a locked rule trips the gate", () => {
    const real = canonicalCrosswalkPayload();
    const poisoned = real.replace(
      '"committed-state-file":"secrets-management"',
      '"committed-state-file":"patch-currency"',
    );
    expect(poisoned).not.toBe(real);
    expect(createHash("sha256").update(poisoned).digest("hex")).not.toBe(EXPECTED_CROSSWALK_DIGEST);
  });
});

/** One concern per canonical theme — a full-coverage sweep, so the registry,
 *  licence and per-layer checks see EVERY control ref the crosswalk can emit. */
function allThemeConcerns() {
  const evidences = [
    "bucket is unencrypted at rest",
    "listener does not enforce tls",
    "storage is open to the internet",
    "iam policy uses a wildcard action",
    "no access log or cloudtrail configured",
    "no backup or snapshot retention",
    "hardcoded secret in template",
    "security group allows unrestricted egress",
    "console access without mfa",
    "deprecated end-of-life runtime",
    "privileged container with host network",
    "resource is not tagged with required tags",
  ];
  return evidences.map((evidence, i) => ({ id: `t${i}`, rule_id: `r${i}`, evidence }));
}

describe("crosswalk hub: NIST 800-53 spine + CSF 2.0 pivot", () => {
  it("an encryption-at-rest concern rides the hub to 800-53 + CSF refs", () => {
    const { controls } = mapConcernToControls({
      rule_id: "trivy:AVD-AWS-0088",
      evidence: "S3 bucket does not have server-side encryption enabled",
    });
    const nist = controls.filter((c) => c.framework === "NIST SP 800-53");
    expect(nist.map((c) => c.control)).toEqual(
      expect.arrayContaining(["SC-28", "SC-28(1)", "SC-12", "SC-13"]),
    );
    expect(nist.find((c) => c.control === "SC-28")?.title).toBe(
      "Protection of Information at Rest",
    );
    const csf = controls.filter((c) => c.framework === "NIST CSF 2.0");
    expect(csf.map((c) => c.control)).toContain("PR.DS-01");
  });

  it("the CSF pivot is one mechanical hop — no subcategory without a spine intersection", () => {
    // a backup concern touches CP-6/9/10 only → exactly PR.DS-11 attaches from CSF.
    const { controls } = mapConcernToControls({
      rule_id: "x",
      evidence: "bucket versioning and backup retention disabled",
    });
    const csf = controls.filter((c) => c.framework === "NIST CSF 2.0").map((c) => c.control);
    expect(csf).toEqual(["PR.DS-11"]);
  });

  it("hub pack ids join findings to the Cloud pack's 800-53 + CSF layers", () => {
    const ids = packControlsForConcern({
      rule_id: "trivy:AVD-AWS-0088",
      evidence: "S3 bucket does not have server-side encryption enabled",
    });
    expect(ids).toEqual(expect.arrayContaining(["A2.1", "SC-28", "SC-28(1)", "PR.DS-01"]));
    // sorted + deduped, like every pack-id surface.
    expect(ids).toEqual([...ids].sort());
  });

  it("every canonical theme has a hub row of well-formed 800-53 ids", () => {
    // The theme list is `@arkwarden/crosswalk`, shared with the Cloud, and this
    // is the seam that keeps it honest from THIS side. An authored rule's theme is
    // validated against that vocabulary; the control citation it earns comes from
    // `THEME_TO_NIST` here. A theme in the vocabulary with no hub row would validate
    // and then cite nothing — a rule that passes review and evidences no control —
    // and a hub row outside the vocabulary is a mapping no author can reach.
    //
    // `change-control` is in both because it is the governance band of the native
    // rule pack (action triggers, dynamic destroy protection): change-control facts,
    // not misconfigurations.
    expect(Object.keys(THEME_TO_NIST).sort()).toEqual([...CROSSWALK_THEMES].sort());
    for (const [theme, ids] of Object.entries(THEME_TO_NIST)) {
      expect(ids.length, `theme ${theme} must anchor to the spine`).toBeGreaterThan(0);
      for (const id of ids) expect(id).toMatch(/^[A-Z]{2}-\d+(\(\d+\))?$/);
    }
  });

  it("hub-layer requirement ids stay unique across layers (the pack join key)", () => {
    // Findings carry BARE control ids in `compliance[]`, so two hub layers must
    // never mint the same id or their Cloud verdicts would merge silently.
    const hubFrameworks = new Set([
      "NIST SP 800-53",
      "NIST CSF 2.0",
      "DORA RTS (EU) 2024/1774",
      "NCSC Cyber Assessment Framework",
      "NIS2 CIR (EU) 2024/2690",
      "GDPR security of processing",
    ]);
    const owner = new Map<string, string>();
    for (const [framework, controls] of Object.entries(
      buildCrosswalkReport(allThemeConcerns()).by_framework,
    )) {
      if (!hubFrameworks.has(framework)) continue;
      for (const c of controls) {
        expect(owner.get(c.control) ?? framework, `id ${c.control} claimed twice`).toBe(framework);
        owner.set(c.control, framework);
      }
    }
    expect(owner.size).toBeGreaterThan(30);
  });

  it("the registry is the single naming system: every crosswalk framework resolves", () => {
    const names = new Set(FRAMEWORKS.map((f) => f.name));
    const report = buildCrosswalkReport(allThemeConcerns());
    // the sweep must actually fire every theme, or the checks below go blind.
    const fired = new Set(report.entries.flatMap((e) => e.themes));
    expect(fired.size, "the sweep concerns must cover all 12 themes").toBe(12);
    for (const fw of Object.keys(report.by_framework)) {
      expect(names.has(fw), `ControlRef.framework "${fw}" missing from FRAMEWORKS`).toBe(true);
    }
    // slug ids stay unique — they are the Cloud pack / API join key.
    const ids = FRAMEWORKS.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("the free-only constraint is machine-enforced: ids-only frameworks never embed text", () => {
    // ids-only (paywalled / no-derivative) frameworks may carry only a control id
    // + a short editorial label — never framework text. Label-length is the
    // enforceable proxy: real control text is always longer than a title. The
    // all-theme sweep makes this exhaustive over every emittable control ref.
    const idsOnly = new Set(
      FRAMEWORKS.filter((f) => !canEmbedControlText(f.licence)).map((f) => f.name),
    );
    expect(idsOnly.size).toBeGreaterThan(0);
    const report = buildCrosswalkReport(allThemeConcerns());
    const checked: string[] = [];
    for (const [fw, controls] of Object.entries(report.by_framework)) {
      if (!idsOnly.has(fw)) continue;
      checked.push(fw);
      for (const c of controls) {
        expect(c.title.length, `${fw} ${c.control} title must stay a short label`).toBeLessThan(90);
      }
    }
    // the sweep must reach every ids-only framework the crosswalk references.
    expect(checked.sort()).toEqual(["CIS Controls v8", "SOC 2"]);
  });
});

describe("DORA technical layer", () => {
  it("rides the hub: an encryption finding reaches the RTS crypto articles", () => {
    const { controls } = mapConcernToControls({
      rule_id: "trivy:AVD-AWS-0088",
      evidence: "S3 bucket does not have server-side encryption enabled",
    });
    const dora = controls.filter((c) => c.framework === "DORA RTS (EU) 2024/1774");
    expect(dora.map((c) => c.control)).toEqual(expect.arrayContaining(["RTS-6(2)", "RTS-7(1)"]));
  });

  it("maps the network band to the RTS network-security articles", () => {
    const { controls } = mapConcernToControls({
      rule_id: "checkov:CKV_AWS_260",
      evidence: "Security group allows ingress from 0.0.0.0/0 to port 22",
    });
    const dora = controls
      .filter((c) => c.framework === "DORA RTS (EU) 2024/1774")
      .map((c) => c.control);
    expect(dora).toEqual(expect.arrayContaining(["RTS-13(a)", "RTS-13(d)", "RTS-13(h)"]));
  });

  /**
   * The load-bearing correctness guard for this layer. DORA Level 1
   * (Reg. (EU) 2022/2554) Art. 9 is "Protection and prevention" and Art. 10 is
   * "Detection", while RTS (EU) 2024/1774 Art. 9 is "Capacity and performance
   * management" and Art. 10 is "Vulnerability and patch management" — same
   * numbers, different instruments. Citing a bare "Art. 9" would silently
   * attribute a finding to the wrong regulation in signed evidence.
   */
  it("cites RTS articles unambiguously — never a bare 'Art. N'", () => {
    const report = buildCrosswalkReport(allThemeConcerns());
    const dora = report.by_framework["DORA RTS (EU) 2024/1774"] ?? [];
    expect(dora.length).toBeGreaterThan(0);
    for (const c of dora) {
      expect(c.control, "every DORA id must be RTS-prefixed").toMatch(
        /^RTS-\d+(\(\d+\))?(\([a-z]\))?$/,
      );
    }
  });

  it("keeps the organisational half of DORA out of the engine's emitted refs", () => {
    // Art. 9 (capacity), 19 (HR), 22 (incident policy), 25 (BC testing) and 21(g)
    // (physical) exist in the Cloud pack to state the coverage gap, but an IaC
    // scan must never claim to evidence them.
    const emitted = new Set(
      buildCrosswalkReport(allThemeConcerns())
        .entries.flatMap((e) => e.controls)
        .filter((c) => c.framework === "DORA RTS (EU) 2024/1774")
        .map((c) => c.control),
    );
    for (const orgBand of ["RTS-9", "RTS-18", "RTS-19", "RTS-22", "RTS-25"]) {
      expect(emitted.has(orgBand), `${orgBand} is organisational — never emitted`).toBe(false);
    }
  });
});

describe("NCSC CAF v4.0 layer (B.2)", () => {
  const CAF = "NCSC Cyber Assessment Framework";

  /** Every CAF outcome the engine can emit, across the whole theme sweep. */
  function emittedCafOutcomes(): Set<string> {
    return new Set(
      buildCrosswalkReport(allThemeConcerns())
        .entries.flatMap((e) => e.controls)
        .filter((c) => c.framework === CAF)
        .map((c) => c.control),
    );
  }

  it("rides the hub: an at-rest encryption finding reaches B3.c Stored Data", () => {
    const { controls } = mapConcernToControls({
      rule_id: "trivy:AVD-AWS-0088",
      evidence: "S3 bucket does not have server-side encryption enabled",
    });
    const caf = controls.filter((c) => c.framework === CAF).map((c) => c.control);
    expect(caf).toContain("B3.c");
    // and NOT the in-transit outcome — the spine intersection is the only hop.
    expect(caf).not.toContain("B3.b");
  });

  it("maps the access bands to the identity outcomes, not to each other", () => {
    const privileged = mapConcernToControls({
      rule_id: "checkov:CKV_AWS_1",
      evidence: "iam policy uses a wildcard action",
    })
      .controls.filter((c) => c.framework === CAF)
      .map((c) => c.control);
    expect(privileged).toContain("B2.c"); // least-privilege → Privileged User Management
    expect(privileged).not.toContain("B2.a"); // …but it evidences nothing about MFA

    const mfa = mapConcernToControls({ rule_id: "x", evidence: "console access without mfa" })
      .controls.filter((c) => c.framework === CAF)
      .map((c) => c.control);
    expect(mfa).toContain("B2.a");
  });

  /**
   * THE CLAIM BOUNDARY. The CAF is outcome-based and assessed on Indicators of
   * Good Practice, most of which describe organisational behaviour. If an IaC
   * scan ever emitted, say, A1.a (Board Direction) or D1.a (Response Plan), the
   * signed evidence would assert something the engine cannot observe at all.
   * The Cloud pack carries those rows to state the coverage gap; the engine must
   * never cite them.
   */
  it("never claims a CAF outcome an IaC scan cannot observe", () => {
    const emitted = emittedCafOutcomes();
    const organisational = [
      "A1.a", // Board Direction
      "A1.b", // Roles and Responsibilities
      "A1.c", // Decision-making
      "A2.a", // Risk Management Process
      "A2.b", // Understanding Threat
      "A4.a", // Supply Chain
      "A4.b", // Secure Software Development and Support
      "B1.a", // Policy, Process and Procedure Development
      "B1.b", // Policy, Process and Procedure Implementation
      "B2.b", // Device Management
      "B3.a", // Understanding Data
      "B3.d", // Mobile Data
      "B3.e", // Media / Equipment Sanitisation
      "B4.a", // Secure by Design
      "B6.a", // Cyber Security Culture
      "B6.b", // Cyber Security Training
      "C1.c", // Generating Alerts
      "C1.d", // Triage of Security Alerts
      "C2.a", // Threat Hunting
      "D1.a", // Response Plan
      "D1.b", // Response and Recovery Capability
      "D1.c", // Testing and Exercising
      "D2.a", // Post Incident Analysis
      "D2.b", // Using Incidents to Drive Improvements
    ];
    for (const outcome of organisational) {
      expect(emitted.has(outcome), `${outcome} is not IaC-evidenceable — never emitted`).toBe(
        false,
      );
    }
  });

  /**
   * v4.0 restructured the contributing outcomes: A2.b became "Understanding
   * Threat", A4.b "Secure Software Development and Support" is new, C1 lost an
   * outcome to consolidation and C2 collapsed to a single "Threat Hunting". A
   * v3.2-shaped mapping would cite codes that no longer exist, so pin the exact
   * set this layer was authored against.
   */
  it("cites only v4.0 contributing-outcome codes", () => {
    const emitted = [...emittedCafOutcomes()].sort();
    expect(emitted).toEqual([
      "A3.a",
      "B2.a",
      "B2.c",
      "B2.d",
      "B3.b",
      "B3.c",
      "B4.b",
      "B4.d",
      "B5.a",
      "B5.b",
      "C1.a",
      "C1.b",
    ]);
    // B4.c (Secure Management) anchors to CM-3/4/5, which only the
    // change-control theme carries — a governance band the misconfiguration
    // sweep above deliberately does not fire. It brings B4.b along because
    // change-control also carries CM-2 (baseline configuration), the same
    // fan-out that already lights CSF PR.PS-01 for this theme.
    const changeControl = hubControlsForThemes(["change-control"])
      .filter((c) => c.framework === CAF)
      .map((c) => c.control);
    expect(changeControl).toEqual(["B4.b", "B4.c"]);
  });

  /**
   * `packControlsForThemes` merges the hub layers' ids into the SAME flat id
   * namespace as the hand-themed UK pack ids, and a finding's `compliance[]`
   * carries bare ids. CAF outcome codes (`A3.a`) sit one character away from
   * Cyber Essentials control ids (`A2.1`) in that namespace, so a collision
   * would silently merge two frameworks' verdicts in the Cloud dashboard.
   */
  it("CAF outcome codes never collide with a hand-themed UK pack id", () => {
    const cafIds = new Set(
      hubControlsForThemes(Object.keys(THEME_TO_NIST))
        .filter((c) => c.framework === CAF)
        .map((c) => c.control),
    );
    expect(cafIds.size).toBeGreaterThan(0);
    // every non-hub pack id the engine can emit
    const handThemed = new Set<string>();
    for (const theme of Object.keys(THEME_TO_NIST)) {
      const hub = new Set(hubControlsForThemes([theme]).map((c) => c.control));
      for (const id of packControlsForThemes([theme])) if (!hub.has(id)) handThemed.add(id);
    }
    expect(handThemed.size).toBeGreaterThan(0);
    for (const id of cafIds) {
      expect(handThemed.has(id), `CAF ${id} collides with a UK pack control id`).toBe(false);
    }
  });
});

describe("NIS2 CIR (EU) 2024/2690 layer (XWALK-EU wave 1)", () => {
  const CIR = "NIS2 CIR (EU) 2024/2690";

  it("rides the hub: a crypto finding reaches the Annex cryptography point", () => {
    const { controls } = mapConcernToControls({
      rule_id: "trivy:AVD-AWS-0088",
      evidence: "S3 bucket does not have server-side encryption enabled",
    });
    const cir = controls.filter((c) => c.framework === CIR).map((c) => c.control);
    expect(cir).toEqual(expect.arrayContaining(["CIR-9.2"]));
  });

  it("maps the network band to the network-security and segmentation points", () => {
    const { controls } = mapConcernToControls({
      rule_id: "checkov:CKV_AWS_260",
      evidence: "Security group allows ingress from 0.0.0.0/0 to port 22",
    });
    const cir = controls.filter((c) => c.framework === CIR).map((c) => c.control);
    expect(cir).toEqual(expect.arrayContaining(["CIR-6.7", "CIR-6.8"]));
  });

  /**
   * The same correctness guard the DORA layer carries, for the same reason. The
   * CIR's Annex POINT numbers ("6.3") are not NIS2 (Directive (EU) 2022/2555)
   * ARTICLE numbers, and NIS2 Art. 6 is "Definitions" while Annex point 6 is
   * acquisition/development/maintenance. A bare "6.3" in signed evidence would
   * read as a directive citation it is not.
   */
  it("cites Annex points unambiguously — never a bare point number", () => {
    const cir = buildCrosswalkReport(allThemeConcerns()).by_framework[CIR] ?? [];
    expect(cir.length).toBeGreaterThan(0);
    for (const c of cir) {
      expect(c.control, "every CIR id must be CIR-prefixed").toMatch(/^CIR-\d+\.\d+$/);
    }
  });

  it("never claims an Annex point outside the config band", () => {
    // Incident handling, supply chain, HR, training, crisis management and
    // physical security exist in the Cloud pack to state the coverage gap; an
    // IaC scan must never evidence them.
    const emitted = new Set(
      (buildCrosswalkReport(allThemeConcerns()).by_framework[CIR] ?? []).map((c) => c.control),
    );
    for (const orgBand of [
      "CIR-1.1",
      "CIR-2.1",
      "CIR-3.1",
      "CIR-3.5",
      "CIR-4.1",
      "CIR-4.3",
      "CIR-5.1",
      "CIR-6.2",
      "CIR-6.5",
      "CIR-7.1",
      "CIR-8.1",
      "CIR-8.2",
      "CIR-9.1",
      "CIR-10",
      "CIR-11.1",
      "CIR-12.1",
      "CIR-13.1",
      "CIR-13.3",
    ]) {
      expect(emitted.has(orgBand), `${orgBand} is outside the config band`).toBe(false);
    }
  });
});

describe("GDPR security of processing layer (XWALK-EU wave 2)", () => {
  const GDPR = "GDPR security of processing";

  it("rides the hub: an unencrypted store reaches Art. 32(1)(a)", () => {
    const { controls } = mapConcernToControls({
      rule_id: "trivy:AVD-AWS-0088",
      evidence: "S3 bucket does not have server-side encryption enabled",
    });
    const gdpr = controls.filter((c) => c.framework === GDPR).map((c) => c.control);
    expect(gdpr).toEqual(expect.arrayContaining(["GDPR-32(1)(a)"]));
  });

  it("maps public exposure to data protection BY DEFAULT (Art. 25(2))", () => {
    const { controls } = mapConcernToControls({
      rule_id: "checkov:CKV_AWS_20",
      evidence: "S3 bucket is publicly readable to anonymous users",
    });
    const gdpr = controls.filter((c) => c.framework === GDPR).map((c) => c.control);
    expect(gdpr).toEqual(expect.arrayContaining(["GDPR-25(2)"]));
  });

  /**
   * The layer's honesty bar. Art. 32(1)(d) (regular testing and evaluation),
   * 32(2) (risk assessment), 32(3) (codes of conduct) and 32(4) (processing on
   * instructions) are process and contractual obligations — a scanner finding
   * that lit one would assert something about the controller's PROCESS from a
   * resource attribute. Art. 25(1) (by design) is the same: a design rationale,
   * not a declared configuration.
   */
  it("never claims a process, contractual or design obligation", () => {
    const emitted = new Set(
      (buildCrosswalkReport(allThemeConcerns()).by_framework[GDPR] ?? []).map((c) => c.control),
    );
    expect(emitted.size).toBeGreaterThan(0);
    for (const processBand of [
      "GDPR-25(1)",
      "GDPR-32(1)(d)",
      "GDPR-32(2)",
      "GDPR-32(3)",
      "GDPR-32(4)",
    ]) {
      expect(emitted.has(processBand), `${processBand} is not code-verifiable`).toBe(false);
    }
  });

  /**
   * Scope guard. The registry name and every emitted citation must carry
   * "security of processing" — a surface that shortened this to "GDPR" would
   * imply the product speaks to lawful basis, data-subject rights, transfers
   * and DPIAs, none of which it can observe. The ids are article-qualified for
   * the same reason.
   */
  it("is scoped in its own name and cites article numbers, never bare 'GDPR'", () => {
    const def = FRAMEWORKS.find((f) => f.id === "gdpr-security-of-processing");
    expect(def?.name).toBe("GDPR security of processing");
    expect(def?.revision).toBe("Reg. (EU) 2016/679, Arts. 25 and 32");
    const gdpr = buildCrosswalkReport(allThemeConcerns()).by_framework[GDPR] ?? [];
    expect(gdpr.length).toBeGreaterThan(0);
    for (const c of gdpr) {
      expect(c.control, "every GDPR id must name its article").toMatch(
        /^GDPR-\d+\(\d+\)(\([a-z]\))?$/,
      );
    }
  });
});
