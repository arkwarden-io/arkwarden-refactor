import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EVIDENCE_FILE, PRODUCT_NAME } from "#app/brand";
import { runVerifyEvidenceCli } from "#app/commands/verifyEvidence";

// The verifier itself (keygen, sign, tamper, exit codes) is
// `@arkwarden/attest`'s and is tested there. What this repo owns is the
// binding: the subcommand name, the product name and the example artefact path
// that the shared CLI prints. Only that is asserted here.

let logSpy: ReturnType<typeof vi.spyOn>;
let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${code}`);
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runVerifyEvidenceCli (product binding)", () => {
  it("binds the verify-evidence subcommand, product name and example artefact", async () => {
    await runVerifyEvidenceCli({ args: ["--help"], prog: "arkwarden-refactor" });
    const out = logSpy.mock.calls.join("\n");
    expect(out).toContain("usage: arkwarden-refactor verify-evidence");
    expect(out).toContain(`verify a ${PRODUCT_NAME} compliance artefact`);
    expect(out).toContain(`compliance/${EVIDENCE_FILE}`);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("refuses an unpinned verification with exit 2 before reading any file", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      runVerifyEvidenceCli({
        args: ["missing.json", "missing.json.sig", "missing.pem"],
        prog: "arkwarden-refactor",
      }),
    ).rejects.toThrow("process.exit:2");
    const err = errSpy.mock.calls.join("\n");
    expect(err).toContain("--fingerprint");
    expect(err).toContain("usage: arkwarden-refactor verify-evidence");
    expect(err).not.toContain("could not read");
  });
});
