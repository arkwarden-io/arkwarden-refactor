import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadInframendConfig,
  parseInframendConfig,
} from "#app/utils/inframendConfig";

describe("parseInframendConfig", () => {
  it("reads scalar values verbatim", () => {
    const { values, warnings } = parseInframendConfig(
      [
        "scan_scope: diff",
        "severity_threshold: high",
        "module_catalogue: ./modules/net",
      ].join("\n"),
    );
    expect(values).toEqual({
      scan_scope: "diff",
      severity_threshold: "high",
      module_catalogue: "./modules/net",
    });
    expect(warnings).toEqual([]);
  });

  it("joins list values with newlines (so the input parsers split them)", () => {
    const { values } = parseInframendConfig(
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

  it("warns and skips an unrecognised key", () => {
    const { values, warnings } = parseInframendConfig(
      "nope: 1\ntools_enabled: trivy",
    );
    expect(values).toEqual({ tools_enabled: "trivy" });
    expect(warnings).toEqual([
      expect.stringContaining('unrecognised key "nope"'),
    ]);
  });

  it("warns and skips a value of the wrong shape (a mapping)", () => {
    const { values, warnings } = parseInframendConfig("tools_enabled:\n  a: 1");
    expect(values).toEqual({});
    expect(warnings).toEqual([
      expect.stringContaining("expected a string or a list"),
    ]);
  });

  it("ignores blank list entries, dropping the key when nothing remains", () => {
    const { values } = parseInframendConfig(
      "allowed_paths:\n  - ''\n  - '   '",
    );
    expect(values.allowed_paths).toBeUndefined();
  });

  it("treats an empty / comment-only file as a valid no-op", () => {
    expect(parseInframendConfig("# just a comment\n")).toEqual({
      values: {},
      warnings: [],
    });
    expect(parseInframendConfig("")).toEqual({ values: {}, warnings: [] });
  });

  it("warns on malformed YAML instead of throwing", () => {
    const { values, warnings } = parseInframendConfig(
      "tools_enabled: [unterminated",
    );
    expect(values).toEqual({});
    expect(warnings).toEqual([expect.stringContaining("not valid YAML")]);
  });

  it("warns when the document is a list, not a mapping", () => {
    const { values, warnings } = parseInframendConfig("- trivy\n- checkov");
    expect(values).toEqual({});
    expect(warnings).toEqual([
      expect.stringContaining("must be a YAML mapping"),
    ]);
  });
});

describe("parseInframendConfig (json)", () => {
  it("reads recognised keys from a JSON object (scalars and arrays)", () => {
    const { values, warnings } = parseInframendConfig(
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
    const { values, warnings } = parseInframendConfig(
      JSON.stringify({ nope: 1, scan_scope: "diff" }),
      "json",
    );
    expect(values).toEqual({ scan_scope: "diff" });
    expect(warnings).toEqual([expect.stringContaining(".inframend.json")]);
  });

  it("warns on malformed JSON instead of throwing", () => {
    const { values, warnings } = parseInframendConfig(
      "{ not valid json",
      "json",
    );
    expect(values).toEqual({});
    expect(warnings).toEqual([expect.stringContaining("not valid JSON")]);
  });

  it("warns when the JSON document is an array, not an object", () => {
    const { values, warnings } = parseInframendConfig(
      JSON.stringify(["trivy"]),
      "json",
    );
    expect(values).toEqual({});
    expect(warnings).toEqual([
      expect.stringContaining("must be a JSON object"),
    ]);
  });

  it("treats an empty JSON file as a valid no-op (would otherwise throw)", () => {
    expect(parseInframendConfig("", "json")).toEqual({
      values: {},
      warnings: [],
    });
    expect(parseInframendConfig("   \n", "json")).toEqual({
      values: {},
      warnings: [],
    });
  });
});

describe("loadInframendConfig", () => {
  const dirs: string[] = [];
  const makeDir = (files: Record<string, string>): string => {
    const dir = mkdtempSync(join(tmpdir(), "inframend-cfg-"));
    dirs.push(dir);
    for (const [name, content] of Object.entries(files))
      writeFileSync(join(dir, name), content);
    return dir;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("reads a .inframend.yml from the given dir", () => {
    const dir = makeDir({
      ".inframend.yml": "tools_enabled: tflint\nscan_scope: diff",
    });
    expect(loadInframendConfig(dir)).toEqual({
      tools_enabled: "tflint",
      scan_scope: "diff",
    });
  });

  it("falls back to the .yaml spelling", () => {
    const dir = makeDir({ ".inframend.yaml": "severity_threshold: high" });
    expect(loadInframendConfig(dir)).toEqual({ severity_threshold: "high" });
  });

  it("reads a .inframend.json from the given dir", () => {
    const dir = makeDir({
      ".inframend.json": JSON.stringify({
        tools_enabled: "tflint",
        scan_scope: "diff",
      }),
    });
    expect(loadInframendConfig(dir)).toEqual({
      tools_enabled: "tflint",
      scan_scope: "diff",
    });
  });

  it("prefers .inframend.json over .inframend.yml when both exist", () => {
    const dir = makeDir({
      ".inframend.json": JSON.stringify({ scan_scope: "diff" }),
      ".inframend.yml": "scan_scope: full",
    });
    expect(loadInframendConfig(dir)).toEqual({ scan_scope: "diff" });
  });

  it("returns {} when no config file is present", () => {
    const dir = makeDir({ "main.tf": "" });
    expect(loadInframendConfig(dir)).toEqual({});
  });
});
