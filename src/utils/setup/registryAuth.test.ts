import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildRegistryTokenEnv,
  DEFAULT_REGISTRY_HOST,
  registryHosts,
  registryTokenEnvName,
  resolveModuleCredentialEnv,
  resolveRegistryTokenEnv,
} from "#app/utils/setup/registryAuth";

describe("registryTokenEnvName", () => {
  it("encodes the HCP host per Terraform's TF_TOKEN_<host> rule", () => {
    expect(registryTokenEnvName("app.terraform.io")).toBe("TF_TOKEN_app_terraform_io");
  });

  it("encodes a hyphen as a double underscore and a dot as a single underscore", () => {
    // Terraform's documented encoding: `.` → `_`, `-` → `__` (a literal `-` is
    // invalid in an env var name).
    expect(registryTokenEnvName("private.example-registry.io")).toBe(
      "TF_TOKEN_private_example__registry_io",
    );
  });

  it("lower-cases the host (registry hosts are case-insensitive)", () => {
    expect(registryTokenEnvName("TFE.Acme.Internal")).toBe("TF_TOKEN_tfe_acme_internal");
  });
});

describe("registryHosts", () => {
  it("defaults to the HCP host when none is given", () => {
    expect(registryHosts(undefined)).toEqual([DEFAULT_REGISTRY_HOST]);
    expect(registryHosts("")).toEqual([DEFAULT_REGISTRY_HOST]);
    expect(registryHosts("   ")).toEqual([DEFAULT_REGISTRY_HOST]);
  });

  it("splits comma- and newline-separated hosts and de-dupes case-insensitively", () => {
    expect(registryHosts("app.terraform.io, tfe.acme.internal\nApp.Terraform.io")).toEqual([
      "app.terraform.io",
      "tfe.acme.internal",
    ]);
  });
});

describe("buildRegistryTokenEnv", () => {
  it("emits one TF_TOKEN_<host> per host, carrying the token only in the value", () => {
    const env = buildRegistryTokenEnv("supersecret", ["app.terraform.io", "tfe.acme.internal"]);
    expect(env.TF_TOKEN_app_terraform_io).toBe("supersecret");
    expect(env.TF_TOKEN_tfe_acme_internal).toBe("supersecret");
    // the token must never leak into a key name.
    for (const key of Object.keys(env)) expect(key).not.toContain("supersecret");
  });

  it("returns {} for a blank token or no usable host", () => {
    expect(buildRegistryTokenEnv("  ", ["app.terraform.io"])).toEqual({});
    expect(buildRegistryTokenEnv("t", [])).toEqual({});
    expect(buildRegistryTokenEnv("t", ["  "])).toEqual({});
  });
});

describe("resolveRegistryTokenEnv", () => {
  it("returns undefined without a token (the common public-registry case)", () => {
    expect(resolveRegistryTokenEnv({})).toBeUndefined();
    expect(resolveRegistryTokenEnv({ registryToken: "   " })).toBeUndefined();
  });

  it("defaults to the HCP host when only a token is supplied", () => {
    const env = resolveRegistryTokenEnv({ registryToken: "tok" });
    expect(env).toEqual({ TF_TOKEN_app_terraform_io: "tok" });
  });

  it("authorises the explicit host list when registryHost is given", () => {
    const env = resolveRegistryTokenEnv({
      registryToken: "tok",
      registryHost: "tfe.acme.internal",
    });
    expect(env).toEqual({ TF_TOKEN_tfe_acme_internal: "tok" });
  });
});

describe("resolveModuleCredentialEnv", () => {
  it("returns undefined when neither a git nor a registry credential is configured", () => {
    expect(resolveModuleCredentialEnv({})).toBeUndefined();
  });

  it("merges the git-transport credential and the registry token (disjoint key namespaces)", () => {
    const env = resolveModuleCredentialEnv({
      moduleFetchToken: "ghp_x",
      registryToken: "reg",
    });
    // GIT_CONFIG_* from moduleFetch, TF_TOKEN_* from registryAuth — both present.
    expect(env?.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
    expect(env?.TF_TOKEN_app_terraform_io).toBe("reg");
  });

  it("works with only a registry token (no git module credential)", () => {
    const env = resolveModuleCredentialEnv({ registryToken: "reg" });
    expect(env).toEqual({ TF_TOKEN_app_terraform_io: "reg" });
  });
});

// Regression guard for the C5 assess-path gap: the GIT-ONLY resolver
// (`resolveModuleFetchEnv`) must never be called directly by a terraform-subprocess
// site — those must use the MERGED `resolveModuleCredentialEnv` so a private-registry
// token reaches init/scan/plan. The only legitimate references to the git-only
// resolver are its own definition + tests, and registryAuth.ts (which composes it).
describe("module-credential resolver wiring", () => {
  it("no subprocess site bypasses the merged resolver by calling resolveModuleFetchEnv directly", () => {
    const srcDir = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
    const allowed = new Set([
      join("utils", "setup", "moduleFetch.ts"),
      join("utils", "setup", "moduleFetch.test.ts"),
      join("utils", "setup", "moduleFetch.unfenced.test.ts"),
      join("utils", "setup", "registryAuth.ts"),
      // this guard names the symbol in its own assertions.
      join("utils", "setup", "registryAuth.test.ts"),
      // payload.ts only mentions the symbol in explanatory comments.
      join("utils", "config", "payload.ts"),
    ]);
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const abs = join(dir, entry);
        if (statSync(abs).isDirectory()) {
          walk(abs);
          continue;
        }
        if (!abs.endsWith(".ts")) continue;
        const rel = abs.slice(srcDir.length + 1);
        if (allowed.has(rel)) continue;
        if (readFileSync(abs, "utf8").includes("resolveModuleFetchEnv")) offenders.push(rel);
      }
    };
    walk(srcDir);
    expect(offenders).toEqual([]);
  });
});
