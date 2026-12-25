import { describe, expect, it } from "vitest";
import type { ScanSession } from "#app/mcp/terraform/scanSession";
import type { Concern } from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import {
  cloudOnlyFindings,
  cloudRefFields,
  MAX_PASS_FINDINGS,
  unmanagedBasis,
  wireId,
} from "#app/utils/cloud/cloudFindings";
import { buildReportBody } from "#app/utils/cloud/cloudReport";

type Cloud = NonNullable<ScanSession["cloudFindings"]>;

const concern = (over: Partial<Concern> = {}): Concern => ({
  id: "c-1",
  source: "reviewer",
  rule_id: "reviewer:aws-s3_bucket_public_access",
  severity: "high",
  category: "security",
  evidence: "Bucket is public",
  location: { file: "main.tf", line: 3 },
  remediation_hint: null,
  ...over,
});

const state = (concerns: Concern[], cloudFindings?: Cloud) =>
  ({
    scanSession: { lastScanConcerns: concerns, ...(cloudFindings ? { cloudFindings } : {}) },
  }) as unknown as ToolState;

const empty = (over: Partial<Cloud> = {}): Cloud => ({
  refs: new Map(),
  unmanaged: [],
  passes: [],
  complete: true,
  ...over,
});

const unmanaged = (over: Record<string, unknown> = {}) => ({
  rule: "aws-s3_bucket_public_access",
  severity: "high" as const,
  title: "Bucket is public",
  uid: "prowler-aws-a",
  resource_uid: "arn:aws:s3:::a",
  import_outcome: "import_available" as const,
  ...over,
});

const pass = (uid: string, over: Record<string, unknown> = {}) => ({
  uid,
  check: "s3_bucket_public_access",
  provider: "aws",
  resource_uid: `arn:aws:s3:::${uid}`,
  ...over,
});

describe("unmanagedBasis", () => {
  it("is the first id the report can carry, else nothing", () => {
    expect(unmanagedBasis({ uid: "a", resource_uid: "r" })).toBe("a");
    expect(unmanagedBasis({ uid: "u".repeat(513), resource_uid: "r" })).toBe("r");
    expect(
      unmanagedBasis({ uid: "u".repeat(513), resource_uid: "r".repeat(2049) }),
    ).toBeUndefined();
    expect(unmanagedBasis({ uid: "a\nb" })).toBeUndefined();
  });
});

describe("wireId", () => {
  it("passes a plain id within the cap and leaves out anything else, never clipping it", () => {
    expect(wireId("prowler-aws-a", 512)).toBe("prowler-aws-a");
    expect(wireId("u".repeat(512), 512)).toHaveLength(512);
    expect(wireId("u".repeat(513), 512)).toBeUndefined();
    expect(wireId("", 512)).toBeUndefined();
    expect(wireId(null, 512)).toBeUndefined();
    for (const bad of ["a\nb", "a\u0000b", "a b", "a\u007fb"])
      expect(wireId(bad, 512)).toBeUndefined();
  });

  it("refuses bidi controls and zero-width characters", () => {
    const hidden = [
      ...[0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069],
      ...[0x200e, 0x200f, 0x061c, 0x200b, 0x200c, 0x200d, 0xfeff],
    ];
    for (const code of hidden)
      expect(wireId(`a${String.fromCharCode(code)}b`, 512), code.toString(16)).toBeUndefined();
  });
});

describe("cloudRefFields", () => {
  it("names only what a ref has", () => {
    expect(cloudRefFields(undefined)).toEqual({});
    expect(cloudRefFields({ uid: null, resource_uid: null, import_outcome: null })).toEqual({});
    expect(cloudRefFields({ uid: "u", resource_uid: "r", import_outcome: "imported" })).toEqual({
      uid: "u",
      resource_uid: "r",
      import_outcome: "imported",
    });
  });
  it("drops an over-long uid but keeps the outcome", () => {
    expect(
      cloudRefFields({ uid: "u".repeat(600), resource_uid: null, import_outcome: "imported" }),
    ).toEqual({
      import_outcome: "imported",
    });
  });
});

describe("cloudOnlyFindings", () => {
  it("reports a finding on an unmanaged resource with its uid and import_available, and no file", () => {
    const [f] = cloudOnlyFindings(empty({ unmanaged: [unmanaged()] }));
    expect(f).toMatchObject({
      source: "reviewer",
      rule_id: "reviewer:aws-s3_bucket_public_access",
      severity: "high",
      assessability: "not-code-verifiable",
      uid: "prowler-aws-a",
      resource_uid: "arn:aws:s3:::a",
      import_outcome: "import_available",
      compliance: [],
    });
    expect(f).not.toHaveProperty("file");
    expect(f?.concern_id).toMatch(/^[0-9a-f]{40}$/);
    expect(f?.concern_key).toMatch(/^[0-9a-f]{12}$/);
  });

  it("gives two resources of one check two ids and two keys", () => {
    const [a, b] = cloudOnlyFindings(
      empty({
        unmanaged: [
          unmanaged(),
          unmanaged({ uid: "prowler-aws-b", resource_uid: "arn:aws:s3:::b" }),
        ],
      }),
    );
    expect(a?.concern_id).not.toBe(b?.concern_id);
    expect(a?.concern_key).not.toBe(b?.concern_key);
  });

  it("skips a finding that has no id to tell it apart by, and repeats of one", () => {
    expect(
      cloudOnlyFindings(empty({ unmanaged: [unmanaged({ uid: null, resource_uid: null })] })),
    ).toEqual([]);
    expect(cloudOnlyFindings(empty({ unmanaged: [unmanaged(), unmanaged()] }))).toHaveLength(1);
  });

  it("reports a passing check as nothing but its ids, with no text of the scanner's", () => {
    const [f] = cloudOnlyFindings(empty({ passes: [pass("prowler-aws-ok")] }));
    expect(f).toEqual({
      concern_id: expect.stringMatching(/^[0-9a-f]{40}$/),
      concern_key: expect.stringMatching(/^[0-9a-f]{12}$/),
      source: "reviewer",
      rule_id: "reviewer:aws-s3_bucket_public_access",
      severity: "info",
      assessability: "pass",
      compliance: [],
      uid: "prowler-aws-ok",
      resource_uid: "arn:aws:s3:::prowler-aws-ok",
    });
  });

  it("carries at most the pass cap, in uid order, and none without a usable uid", () => {
    const passes = Array.from({ length: MAX_PASS_FINDINGS + 50 }, (_, i) =>
      pass(`u-${String(i).padStart(5, "0")}`),
    );
    const out = cloudOnlyFindings(empty({ passes: [pass("u".repeat(600)), ...passes.reverse()] }));
    expect(out).toHaveLength(MAX_PASS_FINDINGS);
    expect(out[0]?.uid).toBe("u-00000");
    expect(out.every((f) => f.assessability === "pass")).toBe(true);
  });

  it("is empty with nothing recorded", () => {
    expect(cloudOnlyFindings(undefined)).toEqual([]);
  });
});

describe("buildReportBody with live-cloud findings", () => {
  it("adds the uid, resource and outcome to a concern's finding, and no key where it has none", () => {
    const body = buildReportBody(
      state(
        [concern({ id: "c-1" }), concern({ id: "c-2", location: { file: "other.tf", line: 1 } })],
        empty({
          refs: new Map([
            [
              "c-1",
              {
                uid: "prowler-aws-a",
                resource_uid: "arn:aws:s3:::a",
                import_outcome: "imported" as const,
              },
            ],
          ]),
        }),
      ),
    );
    expect(body.findings[0]).toMatchObject({
      uid: "prowler-aws-a",
      resource_uid: "arn:aws:s3:::a",
      import_outcome: "imported",
    });
    expect(Object.keys(body.findings[1] ?? {})).not.toContain("uid");
  });

  it("appends the unmanaged and passing records after the concerns, and never lets them push a concern out", () => {
    const concerns = Array.from({ length: 2000 }, (_, i) =>
      concern({ id: `c-${i}`, location: { file: "main.tf", line: i } }),
    );
    const body = buildReportBody(
      state(concerns, empty({ unmanaged: [unmanaged()], passes: [pass("p")] })),
    );
    expect(body.findings).toHaveLength(2000);
    expect(body.findings.every((f) => (f.assessability as string) !== "pass")).toBe(true);

    const small = buildReportBody(
      state([concern()], empty({ unmanaged: [unmanaged()], passes: [pass("p")] })),
    );
    expect(small.findings.map((f) => f.assessability)).toEqual([
      "fail",
      "not-code-verifiable",
      "pass",
    ]);
  });

  it("leaves the posture to the concerns: neither record can raise or clear it", () => {
    const body = buildReportBody(
      state([], empty({ unmanaged: [unmanaged({ severity: "critical" })], passes: [pass("p")] })),
    );
    expect(body.posture).toBe("clean");
    expect(body.findings).toHaveLength(2);
  });

  it("is unchanged for a run with no cloud findings", () => {
    const a = buildReportBody(state([concern()]));
    const b = buildReportBody(state([concern()], empty()));
    expect(b.findings).toEqual(a.findings);
  });
});
