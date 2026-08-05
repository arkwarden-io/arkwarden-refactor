import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runVerifyEvidenceCli } from "#app/commands/verifyEvidence";
import { loadSigningKey, signBytes } from "#app/mcp/terraform/signing";

let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;
let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${code}`);
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** write a signed bundle + sig + pubkey into a temp dir; returns the paths. */
function signedFixture(): {
  bundle: string;
  sig: string;
  pubkey: string;
  dir: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-verify-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const key = loadSigningKey(Buffer.from(pem).toString("base64"))!;
  const bytes = `{"schema":"infraweaver-evidence/v0.2","posture":"needs-attention"}\n`;
  const bundle = join(dir, "infraweaver-evidence.json");
  const sig = `${bundle}.sig`;
  const pubkey = join(dir, "signer.pub.pem");
  writeFileSync(bundle, bytes);
  writeFileSync(sig, `${signBytes(bytes, key)}\n`);
  writeFileSync(
    pubkey,
    publicKey.export({ type: "spki", format: "pem" }).toString(),
  );
  return { bundle, sig, pubkey, dir };
}

describe("runVerifyEvidenceCli", () => {
  it("verifies a signed bundle and reports the key fingerprint", async () => {
    const f = signedFixture();
    await runVerifyEvidenceCli({
      args: [f.bundle, f.sig, f.pubkey],
      prog: "infraweaver",
    });
    const out = logSpy.mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");
    expect(out).toContain("signature OK");
    expect(out).toMatch(/key sha256:[0-9a-f]{64}/);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("fails (exit 1) when the bundle bytes were modified after signing", async () => {
    const f = signedFixture();
    writeFileSync(
      f.bundle,
      `{"schema":"infraweaver-evidence/v0.2","posture":"clean"}\n`,
    );
    await expect(
      runVerifyEvidenceCli({
        args: [f.bundle, f.sig, f.pubkey],
        prog: "infraweaver",
      }),
    ).rejects.toThrow("process.exit:1");
    expect(errorSpy.mock.calls.join("\n")).toContain("FAILED");
  });

  it("fails (exit 1) with usage when arguments are missing", async () => {
    await expect(
      runVerifyEvidenceCli({ args: ["only-one"], prog: "infraweaver" }),
    ).rejects.toThrow("process.exit:1");
    expect(errorSpy.mock.calls.join("\n")).toContain(
      "usage: infraweaver verify-evidence",
    );
  });

  it("prints usage on --help without verifying anything", async () => {
    await runVerifyEvidenceCli({ args: ["--help"], prog: "infraweaver" });
    expect(logSpy.mock.calls.join("\n")).toContain(
      "usage: infraweaver verify-evidence",
    );
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
