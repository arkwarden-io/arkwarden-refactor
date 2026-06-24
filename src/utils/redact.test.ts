import { afterEach, describe, expect, it } from "vitest";

import { _resetRegisteredSecrets, redactSecrets, registerSecret } from "#app/utils/redact";

afterEach(() => {
  _resetRegisteredSecrets();
});

describe("redactSecrets — token shapes", () => {
  it("masks tmnd_ org tokens and tmpx_ proxy tokens, keeping the scheme", () => {
    expect(redactSecrets("token=tmnd_abcDEF1234567890")).toBe("token=tmnd_***");
    // a dotted tmpx_ proxy token (payload.signature) is consumed whole
    expect(redactSecrets("tmpx_eyJvcmciOiJhYmMifQ.ZmFrZXNpZw")).toBe("tmpx_***");
  });

  it("masks the GitHub ghp_/gho_/ghu_/ghs_/ghr_ family and fine-grained PATs", () => {
    expect(redactSecrets("ghs_0123456789abcdefABCDEF")).toBe("ghs_***");
    expect(redactSecrets("ghp_0123456789abcdefABCDEF")).toBe("ghp_***");
    expect(redactSecrets("github_pat_0123456789_abcdefABCDEF")).toBe("github_pat_***");
  });

  it("masks Anthropic keys and AWS access-key ids", () => {
    expect(redactSecrets("key sk-ant-api03-aaaaaaaaaaaaaaaaaaaa")).toBe("key sk-ant-***");
    expect(redactSecrets("AKIAZ4V6E27BEAZMNROW done")).toBe("*** done");
  });

  it("masks the credential after a Bearer scheme, keeping the word", () => {
    expect(redactSecrets("Authorization: Bearer eyJhbGciOiJSUzI1NiJ9.payload.sig")).toBe(
      "Authorization: Bearer ***",
    );
  });

  it("does not touch ordinary text, slugs, or short tokens", () => {
    expect(redactSecrets("disk-utilization-report-v2 is fine")).toBe(
      "disk-utilization-report-v2 is fine",
    );
    expect(redactSecrets("running terraform plan for acme/infra")).toBe(
      "running terraform plan for acme/infra",
    );
    expect(redactSecrets("ghs_short")).toBe("ghs_short");
  });
});

describe("redactSecrets — JSON env dumps", () => {
  it("masks values of properties whose NAME matches the sensitive-env patterns", () => {
    const dump = JSON.stringify({
      HOME: "/root",
      GITHUB_TOKEN: "ghs_xxxxxxxxxxxx",
      API_SECRET: "s",
    });
    const out = redactSecrets(dump);
    expect(out).toContain('"GITHUB_TOKEN":"***"');
    expect(out).toContain('"API_SECRET":"***"');
    expect(out).toContain('"HOME":"/root"');
  });
});

describe("redactSecrets — registered literals", () => {
  it("masks an exact registered value of any shape, on sight", () => {
    registerSecret("super-opaque-credential-value");
    expect(redactSecrets("leaked super-opaque-credential-value here")).toBe("leaked *** here");
  });

  it("ignores values shorter than 8 chars", () => {
    registerSecret("short");
    expect(redactSecrets("short string")).toBe("short string");
  });
});
