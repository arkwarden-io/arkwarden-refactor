import * as core from "@actions/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Concern, RepositoryVisibility } from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import {
  decideFindingDetails,
  emitFindingAnnotations,
  emitPolicyAnnotations,
  findingDetailsShown,
  resolveRepositoryVisibility,
  scanContextOf,
  visibilityFromEvent,
} from "#app/utils/run/findingDetails";

vi.mock("@actions/core", () => ({ error: vi.fn(), warning: vi.fn() }));

function concern(id: string, severity: Concern["severity"]): Concern {
  return {
    id,
    source: "checkov",
    rule_id: "CKV_AWS_20",
    severity,
    category: "security",
    evidence: "bucket is public",
    location: { file: "modules/s3/main.tf", line: 7 },
    remediation_hint: "block public access",
  };
}

const VIOLATION = {
  rule_id: "deny-public-buckets",
  message: "public bucket",
  resource: "aws_s3_bucket.logs",
  reason: "acl is public-read",
  file: "main.tf",
  line: 3,
};

/** Everything an annotation carried: its message and its properties. */
function annotations(): string {
  return JSON.stringify([
    ...vi.mocked(core.error).mock.calls,
    ...vi.mocked(core.warning).mock.calls,
  ]);
}

function stateFor(visibility: RepositoryVisibility | undefined, details: "counts" | "full") {
  const toolState = {} as ToolState;
  decideFindingDetails(toolState, visibility, details);
  return toolState;
}

beforeEach(() => vi.clearAllMocks());

describe("visibilityFromEvent", () => {
  it("prefers repository.visibility, then repository.private", () => {
    expect(visibilityFromEvent({ repository: { visibility: "internal", private: true } })).toBe(
      "internal",
    );
    expect(visibilityFromEvent({ repository: { private: true } })).toBe("private");
    expect(visibilityFromEvent({ repository: { private: false } })).toBe("public");
  });

  it("is unknown when the event does not say", () => {
    for (const raw of [null, "x", {}, { repository: null }, { repository: { visibility: "x" } }]) {
      expect(visibilityFromEvent(raw)).toBeUndefined();
    }
  });
});

describe("resolveRepositoryVisibility", () => {
  const event = (body: unknown) => () => JSON.stringify(body);

  it("takes the event's word first", () => {
    expect(
      resolveRepositoryVisibility({
        eventPath: "/e.json",
        readFile: event({ repository: { visibility: "public" } }),
        repository: { private: true },
      }),
    ).toBe("public");
  });

  it("falls back to the repository the run read when the event does not say (a schedule)", () => {
    expect(
      resolveRepositoryVisibility({
        eventPath: "/e.json",
        readFile: event({ schedule: "0 0 * * *" }),
        repository: { private: true, visibility: "internal" },
      }),
    ).toBe("internal");
    expect(
      resolveRepositoryVisibility({
        eventPath: "/e.json",
        readFile: () => "not json",
        repository: { private: true },
      }),
    ).toBe("private");
  });

  it("is unknown when neither says", () => {
    expect(resolveRepositoryVisibility({ eventPath: undefined, repository: undefined })).toBe(
      undefined,
    );
  });
});

describe("decideFindingDetails", () => {
  it("is held on the tool state, and a state never decided names nothing", () => {
    expect(findingDetailsShown({})).toBe(false);
    expect(findingDetailsShown(stateFor("private", "counts"))).toBe(true);
    expect(findingDetailsShown(stateFor("public", "counts"))).toBe(false);
  });
});

describe("scanContextOf", () => {
  const ctx = (toolState: Partial<ToolState>) => ({
    payload: { cwd: "/w" } as never,
    tmpdir: "/t",
    toolState,
    other: "not handed on",
  });

  it("tells the scan pipeline its log counts findings unless the run may name them", () => {
    expect(scanContextOf(ctx({}))).toEqual({
      payload: { cwd: "/w" },
      tmpdir: "/t",
      countsOnly: true,
    });
    expect(scanContextOf(ctx(stateFor("public", "counts"))).countsOnly).toBe(true);
    expect(scanContextOf(ctx(stateFor(undefined, "counts"))).countsOnly).toBe(true);
    expect(scanContextOf(ctx(stateFor("private", "counts"))).countsOnly).toBe(false);
    expect(scanContextOf(ctx(stateFor("public", "full"))).countsOnly).toBe(false);
  });
});

describe("emitFindingAnnotations", () => {
  const judged = [concern("a", "critical"), concern("b", "low")];
  const gating = new Set(["a"]);

  it.each<[string, RepositoryVisibility | undefined]>([
    ["public", "public"],
    ["unknown", undefined],
  ])("a %s repository gets one annotation that counts the findings", (_, visibility) => {
    emitFindingAnnotations(stateFor(visibility, "counts"), judged, gating);
    expect(core.error).toHaveBeenCalledTimes(1);
    expect(core.warning).not.toHaveBeenCalled();
    const [message, props] = vi.mocked(core.error).mock.calls[0]!;
    expect(message).toContain("2 findings, 1 of them failing the gate");
    expect(message).toContain("`details: full`");
    expect(props).not.toHaveProperty("file");
    for (const named of ["CKV_AWS_20", "modules/s3", "bucket is public", "block public"]) {
      expect(annotations()).not.toContain(named);
    }
  });

  it("a counts-only annotation is a warning when nothing fails the gate, and absent with nothing found", () => {
    emitFindingAnnotations(stateFor("public", "counts"), judged, new Set());
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining("2 findings."), {
      title: "ArkWarden findings",
    });
    vi.clearAllMocks();
    emitFindingAnnotations(stateFor("public", "counts"), [], new Set());
    expect(annotations()).toBe("[]");
  });

  it.each<[string, RepositoryVisibility | undefined, "counts" | "full"]>([
    ["private", "private", "counts"],
    ["internal", "internal", "counts"],
    ["public, with details: full,", "public", "full"],
  ])("a %s repository gets one annotation per finding at its line", (_, visibility, details) => {
    emitFindingAnnotations(stateFor(visibility, details), judged, gating);
    expect(core.error).toHaveBeenCalledWith(expect.stringContaining("bucket is public"), {
      title: "ArkWarden: CKV_AWS_20",
      file: "modules/s3/main.tf",
      startLine: 7,
    });
    expect(core.warning).toHaveBeenCalledTimes(1);
  });
});

describe("emitPolicyAnnotations", () => {
  it("counts the violations on a public repository", () => {
    emitPolicyAnnotations(stateFor("public", "counts"), [VIOLATION, VIOLATION]);
    expect(core.error).toHaveBeenCalledTimes(1);
    expect(vi.mocked(core.error).mock.calls[0]![0]).toContain("2 policy violations");
    for (const named of ["deny-public-buckets", "aws_s3_bucket.logs", "main.tf", "public-read"]) {
      expect(annotations()).not.toContain(named);
    }
  });

  it("annotates each located violation on a private repository", () => {
    emitPolicyAnnotations(stateFor("private", "counts"), [VIOLATION]);
    expect(core.error).toHaveBeenCalledWith(
      "public bucket (aws_s3_bucket.logs: acl is public-read)",
      { title: "policy deny-public-buckets", file: "main.tf", startLine: 3 },
    );
  });
});
