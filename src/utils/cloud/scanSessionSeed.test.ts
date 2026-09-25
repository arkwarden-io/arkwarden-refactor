import { describe, expect, it, vi } from "vitest";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import type { ToolState } from "#app/toolState";
import { seedScanSessionLibraries } from "#app/utils/cloud/scanSessionSeed";
import type { ResolvedPayload } from "#app/utils/config/payload";

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), debug: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

// No committed `.infraweaver.fix-library.json` in the test cwd — stub the local
// read so the assertions are about the CLOUD half and the opt-in gate, not about
// what happens to be on disk.
vi.mock("#app/mcp/terraform/fixMemory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#app/mcp/terraform/fixMemory")>();
  return { ...actual, loadFixMemory: vi.fn(() => []) };
});

function toolState(): ToolState {
  return { scanSession: {} } as unknown as ToolState;
}

function payload(overrides: Partial<ResolvedPayload> = {}): ResolvedPayload {
  return { fixMemory: false, cwd: "/repo", ...overrides } as unknown as ResolvedPayload;
}

const provenFixes = [
  {
    finding_type: "trivy|AVD-AWS-0088",
    category: "security",
    title: "Encrypt the bucket",
  },
];

const noiseProfile = [{ rule: "trivy|AVD-AWS-0088", repos: 4, reasons: ["accepted risk"] }];

const provenTransforms = [
  { transform_id: "aws-5-6:s3-acl", provider: "aws", from_major: 5, to_major: 6, proven: 3 },
];

describe("seedScanSessionLibraries", () => {
  it("does NOT seed the fix library unless the run opted in", () => {
    // The opt-in gate is the point: a prior is a suggested transformation, so it
    // can change what the agent DOES. Seeding it unasked would be a consent
    // failure, not a convenience.
    const state = toolState();
    seedScanSessionLibraries({
      toolState: state,
      payload: payload({ fixMemory: false }),
      runContext: { provenFixes, noiseProfile: [], provenTransforms: [] } as never,
    });
    expect(scanSessionOf(state).fixMemoryLibrary).toBeUndefined();
  });

  it("seeds the fix library from the Cloud fleet when opted in", () => {
    const state = toolState();
    seedScanSessionLibraries({
      toolState: state,
      payload: payload({ fixMemory: true }),
      runContext: { provenFixes, noiseProfile: [], provenTransforms: [] } as never,
    });
    expect(scanSessionOf(state).fixMemoryLibrary).toHaveLength(1);
  });

  it("seeds the noise profile WITHOUT an opt-in", () => {
    // Not gated, deliberately: it changes only the ORDER of a report that already
    // contains everything, so there is nothing to consent to.
    const state = toolState();
    seedScanSessionLibraries({
      toolState: state,
      payload: payload({ fixMemory: false }),
      runContext: { provenFixes: [], noiseProfile, provenTransforms: [] } as never,
    });
    expect(scanSessionOf(state).noiseProfile?.size).toBe(1);
  });

  it("seeds proven transforms WITHOUT an opt-in", () => {
    const state = toolState();
    seedScanSessionLibraries({
      toolState: state,
      payload: payload({ fixMemory: false }),
      runContext: { provenFixes: [], noiseProfile: [], provenTransforms } as never,
    });
    expect(scanSessionOf(state).provenTransformLibrary).toHaveLength(1);
  });

  it("seeds the approved policy rules WITHOUT an opt-in", () => {
    // approval in the Cloud is the consent; the policy gate validates them.
    const state = toolState();
    const policyRules = [{ id: "s3-sse-kms" }];
    seedScanSessionLibraries({
      toolState: state,
      payload: payload({ fixMemory: false }),
      runContext: { provenFixes: [], noiseProfile: [], provenTransforms: [], policyRules } as never,
    });
    expect(scanSessionOf(state).policyRules).toEqual(policyRules);
  });

  it("seeds null — unknown, not empty — when the Cloud did not answer", () => {
    const state = toolState();
    seedScanSessionLibraries({
      toolState: state,
      payload: payload({ fixMemory: false }),
      runContext: {
        provenFixes: [],
        noiseProfile: [],
        provenTransforms: [],
        policyRules: [],
        policyRulesUnavailable: true,
      } as never,
    });
    expect(scanSessionOf(state).policyRules).toBeNull();
  });

  it("leaves an OSS run with empty (not missing) fleet libraries", () => {
    // An unentitled run gets nothing from Cloud. The two non-opt-in libraries must
    // still be SET to empty rather than left undefined, so the ranking code has one
    // shape to read instead of two.
    const state = toolState();
    seedScanSessionLibraries({
      toolState: state,
      payload: payload({ fixMemory: true }),
      runContext: {
        provenFixes: undefined,
        noiseProfile: undefined,
        provenTransforms: undefined,
      } as never,
    });
    // The noise profile is a Map (keyed by rule) and the transform library an
    // array — both SET to empty rather than left undefined, so the ranking code
    // has one shape to read instead of two.
    expect(scanSessionOf(state).noiseProfile?.size).toBe(0);
    expect(scanSessionOf(state).provenTransformLibrary).toEqual([]);
  });

  it("drops malformed Cloud entries rather than failing the run", () => {
    // Version skew between the engine and Cloud must degrade to "no prior", never
    // to a crash before the agent starts.
    const state = toolState();
    expect(() =>
      seedScanSessionLibraries({
        toolState: state,
        payload: payload({ fixMemory: true }),
        runContext: {
          provenFixes: [{ nonsense: true }],
          noiseProfile: [{ nonsense: true }],
          provenTransforms: [{ nonsense: true }],
        } as never,
      }),
    ).not.toThrow();
  });
});
