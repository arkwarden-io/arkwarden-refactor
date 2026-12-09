import * as core from "@actions/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeEnv } from "#app/utils/normalizeEnv";
import { _resetRegisteredSecrets, redactSecrets } from "#app/utils/redact";

vi.mock("@actions/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@actions/core")>()),
  setSecret: vi.fn(),
}));

const PEM =
  "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nabcdefghijklmnop\n-----END PRIVATE KEY-----\n";
const BLOB = JSON.stringify({
  type: "service_account",
  project_id: "proj-1",
  private_key_id: "0123456789abcdef0123",
  private_key: PEM,
  client_email: "sa@proj-1.iam.gserviceaccount.com",
});

describe("normalizeEnv masks the Vertex service-account JSON", () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    for (const k of Object.keys(process.env)) delete process.env[k];
    vi.mocked(core.setSecret).mockClear();
    _resetRegisteredSecrets();
  });

  afterEach(() => {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, originalEnv);
  });

  it("registers the whole document and the private key with the Actions masker", () => {
    process.env.VERTEX_SERVICE_ACCOUNT_JSON = `${BLOB}\n`;
    normalizeEnv();
    const masked = vi.mocked(core.setSecret).mock.calls.map(([value]) => value);
    expect(masked).toContain(BLOB);
    expect(masked).toContain(PEM.trim());
    expect(masked).toContain("0123456789abcdef0123");
    // and the value the rest of the run reads is the trimmed one
    expect(process.env.VERTEX_SERVICE_ACCOUNT_JSON).toBe(BLOB);
  });

  it("scrubs the key from a log line on the sinks core.setSecret does not cover", () => {
    process.env.VERTEX_SERVICE_ACCOUNT_JSON = BLOB;
    normalizeEnv();
    const line = `request failed for key ${PEM.trim().split("\n")[1]} and ${JSON.stringify(PEM)}`;
    const scrubbed = redactSecrets(line);
    expect(scrubbed).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC");
    expect(redactSecrets(BLOB)).not.toContain("abcdefghijklmnop");
  });

  it("masks a value that is not JSON, and leaves a whitespace-only one alone", () => {
    process.env.VERTEX_SERVICE_ACCOUNT_JSON = "not json at all";
    normalizeEnv();
    expect(vi.mocked(core.setSecret)).toHaveBeenCalledWith("not json at all");

    vi.mocked(core.setSecret).mockClear();
    process.env.VERTEX_SERVICE_ACCOUNT_JSON = "  \n";
    normalizeEnv();
    expect(process.env.VERTEX_SERVICE_ACCOUNT_JSON).toBe("  \n");
    expect(vi.mocked(core.setSecret)).not.toHaveBeenCalled();
  });
});
