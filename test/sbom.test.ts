import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";
import {
  CYCLONEDX_COMPATIBLE_SPEC_VERSION,
  CYCLONEDX_SPEC_VERSION,
} from "#app/mcp/terraform/vex";
import {
  buildSbomFromLockfile,
  CYCLONEDX_SBOM_SPEC_VERSION,
  integrityToHash,
  renderSbom,
  splitLockKey,
} from "../scripts/generate-sbom.ts";

describe("splitLockKey", () => {
  it("parses bare, scoped, and peer-suffixed lock keys", () => {
    expect(splitLockKey("arktype@2.2.1")).toEqual({
      name: "arktype",
      version: "2.2.1",
    });
    expect(splitLockKey("@types/node@26.0.1")).toEqual({
      name: "@types/node",
      version: "26.0.1",
    });
    expect(splitLockKey("vitest@4.1.9(@types/node@26.0.1)")).toEqual({
      name: "vitest",
      version: "4.1.9",
    });
  });

  it("rejects keys without a bare version (git/link deps)", () => {
    expect(splitLockKey("@scope")).toBeNull();
    expect(splitLockKey("pkg@github.com/a/b")).toBeNull();
    expect(splitLockKey("pkg@git+https://x")).toBeNull();
  });
});

describe("integrityToHash", () => {
  it("converts an SRI sha512 to a hex CycloneDX hash", () => {
    const b64 = Buffer.from("abc").toString("base64");
    expect(integrityToHash(`sha512-${b64}`)).toEqual({
      alg: "SHA-512",
      content: Buffer.from("abc").toString("hex"),
    });
    expect(integrityToHash(undefined)).toBeNull();
    expect(integrityToHash("md5-xyz")).toBeNull();
  });
});

describe("buildSbomFromLockfile", () => {
  const LOCK = [
    "lockfileVersion: '9.0'",
    "packages:",
    "  arktype@2.2.1:",
    `    resolution: {integrity: sha512-${Buffer.from("x").toString("base64")}}`,
    "  '@types/node@26.0.1':",
    `    resolution: {integrity: sha512-${Buffer.from("y").toString("base64")}}`,
    "",
  ].join("\n");

  it("emits one component per locked package with a purl and hash", () => {
    const sbom = buildSbomFromLockfile(LOCK, "0.3.0");
    expect(sbom.components).toHaveLength(2);
    const scoped = sbom.components.find((c) => c.name === "@types/node");
    expect(scoped?.purl).toBe("pkg:npm/%40types/node@26.0.1");
    expect(scoped?.hashes?.[0]?.alg).toBe("SHA-512");
    expect(sbom.metadata.component.name).toBe("infraweaver");
  });

  it("is deterministic for the same lockfile bytes", () => {
    expect(JSON.stringify(buildSbomFromLockfile(LOCK, "0.3.0"))).toBe(
      JSON.stringify(buildSbomFromLockfile(LOCK, "0.3.0")),
    );
  });
});

describe("the real SBOM", () => {
  it("declares the same CycloneDX version as the VEX emitter", () => {
    // One product, one spec version across every artefact it signs — a supply
    // chain that describes itself in two different schema versions invites the
    // consumer to trust one of them and quietly ignore the other.
    expect(CYCLONEDX_SBOM_SPEC_VERSION).toBe(CYCLONEDX_SPEC_VERSION);
    expect(JSON.parse(renderSbom()).specVersion).toBe(CYCLONEDX_SPEC_VERSION);
  });

  // Validated against BOTH schemas: the SBOM is emitted as 1.7 but stays inside
  // the 1.6 structural subset, so a scanner that has not moved to ECMA-424 2nd
  // ed. can still answer "does this CVE affect Infraweaver?" from our own SBOM.
  for (const spec of [
    CYCLONEDX_SPEC_VERSION,
    CYCLONEDX_COMPATIBLE_SPEC_VERSION,
  ]) {
    it(`renders from pnpm-lock.yaml and validates against the CycloneDX ${spec} schema`, () => {
      const fixtures = new URL("../fixtures/cyclonedx/", import.meta.url);
      const load = (f: string) =>
        JSON.parse(readFileSync(new URL(f, fixtures), "utf8"));
      const ajv = new Ajv({ strict: false, validateFormats: false });
      ajv.addSchema(load("spdx.schema.json"), "spdx.schema.json");
      ajv.addSchema(load("jsf-0.82.schema.json"), "jsf-0.82.schema.json");
      ajv.addSchema(
        load("cryptography-defs.schema.json"),
        "cryptography-defs.schema.json",
      );
      const validate = ajv.compile(load(`bom-${spec}.schema.json`));

      const sbom = JSON.parse(renderSbom());
      const valid = validate(sbom);
      expect(validate.errors ?? []).toEqual([]);
      expect(valid).toBe(true);
      // sanity: the inventory is non-trivial and covers known direct deps.
      expect(sbom.components.length).toBeGreaterThan(100);
      const names = sbom.components.map((c: { name: string }) => c.name);
      expect(names).toContain("arktype");
      expect(names).toContain("esbuild");
    });
  }
});
