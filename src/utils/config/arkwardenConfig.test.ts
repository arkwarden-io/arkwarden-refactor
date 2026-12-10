import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadArkwardenConfig, parseArkwardenConfig } from "#app/utils/config/arkwardenConfig";

describe("parseArkwardenConfig", () => {
  it("reads scalar values verbatim", () => {
    const { values, warnings } = parseArkwardenConfig(
      ["scan_scope: diff", "severity_threshold: high", "module_catalogue: ./modules/net"].join(
        "\n",
      ),
    );
    expect(values).toEqual({
      scan_scope: "diff",
      severity_threshold: "high",
      module_catalogue: "./modules/net",
    });
    expect(warnings).toEqual([]);
  });

  it("joins list values with newlines (so the input parsers split them)", () => {
    const { values } = parseArkwardenConfig(
      [
        "tools_enabled:",
        "  - trivy",
        "  - -tflint",
        "protected_paths:",
        "  - prod/**",
        "  - '**/state/**'",
      ].join("\n"),
    );
    expect(values.tools_enabled).toBe("trivy\n-tflint");
    expect(values.protected_paths).toBe("prod/**\n**/state/**");
  });

  it("reads the shell network keys, a list joined by newlines", () => {
    const { values, warnings } = parseArkwardenConfig(
      [
        "shell_network_allow:",
        "  - mirror.example.com",
        "  - '*.cdn.example.com'",
        "shell_network: open",
      ].join("\n"),
    );
    expect(values.shell_network_allow).toBe("mirror.example.com\n*.cdn.example.com");
    expect(values.shell_network).toBe("open");
    expect(warnings).toEqual([]);
  });

  it("carries the naming block as JSON text, and refuses anything but a mapping", () => {
    const { values, warnings } = parseArkwardenConfig(
      ["naming:", "  preset: azure-caf", "  env: [dev, prod]"].join("\n"),
    );
    expect(JSON.parse(values.naming ?? "")).toEqual({ preset: "azure-caf", env: ["dev", "prod"] });
    expect(warnings).toEqual([]);
    expect(parseArkwardenConfig("naming: {}").values.naming).toBe("{}");
    expect(parseArkwardenConfig("naming: azure-caf").warnings).toEqual([
      expect.stringContaining('ignoring "naming" — expected a mapping'),
    ]);
  });

  it("warns and skips an unrecognised key", () => {
    const { values, warnings } = parseArkwardenConfig("nope: 1\ntools_enabled: trivy");
    expect(values).toEqual({ tools_enabled: "trivy" });
    expect(warnings).toEqual([expect.stringContaining('unrecognised key "nope"')]);
  });

  it("warns and skips a value of the wrong shape (a mapping)", () => {
    const { values, warnings } = parseArkwardenConfig("tools_enabled:\n  a: 1");
    expect(values).toEqual({});
    expect(warnings).toEqual([expect.stringContaining("expected a string or a list")]);
  });

  it("ignores blank list entries, dropping the key when nothing remains", () => {
    const { values } = parseArkwardenConfig("allowed_paths:\n  - ''\n  - '   '");
    expect(values.allowed_paths).toBeUndefined();
  });

  it("treats an empty / comment-only file as a valid no-op", () => {
    expect(parseArkwardenConfig("# just a comment\n")).toEqual({
      values: {},
      warnings: [],
    });
    expect(parseArkwardenConfig("")).toEqual({ values: {}, warnings: [] });
  });

  it("warns on malformed YAML instead of throwing", () => {
    const { values, warnings } = parseArkwardenConfig("tools_enabled: [unterminated");
    expect(values).toEqual({});
    expect(warnings).toEqual([expect.stringContaining("not valid YAML")]);
  });

  it("warns when the document is a list, not a mapping", () => {
    const { values, warnings } = parseArkwardenConfig("- trivy\n- checkov");
    expect(values).toEqual({});
    expect(warnings).toEqual([expect.stringContaining("must be a YAML mapping")]);
  });
});

describe("parseArkwardenConfig (json)", () => {
  it("reads recognised keys from a JSON object (scalars and arrays)", () => {
    const { values, warnings } = parseArkwardenConfig(
      JSON.stringify({
        tools_enabled: "trivy",
        allowed_paths: ["infra/**", "modules/**"],
      }),
      "json",
    );
    expect(values).toEqual({
      tools_enabled: "trivy",
      allowed_paths: "infra/**\nmodules/**",
    });
    expect(warnings).toEqual([]);
  });

  it("warns on unrecognised keys but keeps the valid ones (json wording)", () => {
    const { values, warnings } = parseArkwardenConfig(
      JSON.stringify({ nope: 1, scan_scope: "diff" }),
      "json",
    );
    expect(values).toEqual({ scan_scope: "diff" });
    expect(warnings).toEqual([expect.stringContaining(".arkwarden.json")]);
  });

  it("warns on malformed JSON instead of throwing", () => {
    const { values, warnings } = parseArkwardenConfig("{ not valid json", "json");
    expect(values).toEqual({});
    expect(warnings).toEqual([expect.stringContaining("not valid JSON")]);
  });

  it("warns when the JSON document is an array, not an object", () => {
    const { values, warnings } = parseArkwardenConfig(JSON.stringify(["trivy"]), "json");
    expect(values).toEqual({});
    expect(warnings).toEqual([expect.stringContaining("must be a JSON object")]);
  });

  it("treats an empty JSON file as a valid no-op (would otherwise throw)", () => {
    expect(parseArkwardenConfig("", "json")).toEqual({
      values: {},
      warnings: [],
    });
    expect(parseArkwardenConfig("   \n", "json")).toEqual({
      values: {},
      warnings: [],
    });
  });
});

describe("loadArkwardenConfig", () => {
  const dirs: string[] = [];
  const makeDir = (files: Record<string, string>): string => {
    const dir = mkdtempSync(join(tmpdir(), "arkwarden-cfg-"));
    dirs.push(dir);
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    return dir;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("reads a .arkwarden.yml from the given dir", () => {
    const dir = makeDir({
      ".arkwarden.yml": "tools_enabled: tflint\nscan_scope: diff",
    });
    expect(loadArkwardenConfig(dir)).toEqual({
      tools_enabled: "tflint",
      scan_scope: "diff",
    });
  });

  it("falls back to the .yaml spelling", () => {
    const dir = makeDir({ ".arkwarden.yaml": "severity_threshold: high" });
    expect(loadArkwardenConfig(dir)).toEqual({ severity_threshold: "high" });
  });

  it("reads a .arkwarden.json from the given dir", () => {
    const dir = makeDir({
      ".arkwarden.json": JSON.stringify({
        tools_enabled: "tflint",
        scan_scope: "diff",
      }),
    });
    expect(loadArkwardenConfig(dir)).toEqual({
      tools_enabled: "tflint",
      scan_scope: "diff",
    });
  });

  it("prefers .arkwarden.json over .arkwarden.yml when both exist", () => {
    const dir = makeDir({
      ".arkwarden.json": JSON.stringify({ scan_scope: "diff" }),
      ".arkwarden.yml": "scan_scope: full",
    });
    expect(loadArkwardenConfig(dir)).toEqual({ scan_scope: "diff" });
  });

  it("returns {} when no config file is present", () => {
    const dir = makeDir({ "main.tf": "" });
    expect(loadArkwardenConfig(dir)).toEqual({});
  });

  it("fails the run on a misspelt key instead of falling back to defaults", () => {
    const dir = makeDir({ ".arkwarden.yml": 'required_control: ["Cyber Essentials"]' });
    expect(() => loadArkwardenConfig(dir)).toThrow(/required_control/);
  });

  it("fails the run on a gate key with the wrong shape", () => {
    const dir = makeDir({ ".arkwarden.yml": "block_on_inconclusive:\n  nested: true" });
    expect(() => loadArkwardenConfig(dir)).toThrow(/block_on_inconclusive/);
  });

  it("fails the run on an unknown preset and on an unparseable file", () => {
    expect(() =>
      loadArkwardenConfig(makeDir({ ".arkwarden.yml": "extends: [arkwarden:ukcyberessentials]" })),
    ).toThrow(/unknown preset/);
    expect(() =>
      loadArkwardenConfig(makeDir({ ".arkwarden.yml": "scan_scope: a\nscan_scope: b" })),
    ).toThrow(/not valid YAML/);
  });

  it("names the file in the error and never echoes its text", () => {
    const dir = makeDir({ ".arkwarden.yml": "tools_enabled: [SECRET-VALUE-123" });
    let message = "";
    try {
      loadArkwardenConfig(dir);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/\.arkwarden\.yml/);
    expect(message).not.toContain("SECRET-VALUE-123");
  });

  it("refuses a symlinked config instead of following it", () => {
    const dir = makeDir({ "real.yml": "scan_scope: diff" });
    symlinkSync(join(dir, "real.yml"), join(dir, ".arkwarden.yml"));
    expect(() => loadArkwardenConfig(dir)).toThrow(/symbolic link/);
  });

  it("refuses a config that is not a regular file", () => {
    const dir = makeDir({});
    symlinkSync("/dev/zero", join(dir, ".arkwarden.yml"));
    expect(() => loadArkwardenConfig(dir)).toThrow(/symbolic link|regular file/);
  });

  it("refuses an oversized config without reading it", () => {
    const dir = makeDir({ ".arkwarden.yml": `# ${"x".repeat(300 * 1024)}\nscan_scope: diff` });
    expect(() => loadArkwardenConfig(dir)).toThrow(/larger than/);
  });
});
