import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadInfraweaverConfig, parseInfraweaverConfig } from "#app/utils/config/infraweaverConfig";

describe("parseInfraweaverConfig", () => {
  it("reads scalar values verbatim", () => {
    const { values, warnings } = parseInfraweaverConfig(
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
    const { values } = parseInfraweaverConfig(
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
    const { values, warnings } = parseInfraweaverConfig(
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

  it("warns and skips an unrecognised key", () => {
    const { values, warnings } = parseInfraweaverConfig("nope: 1\ntools_enabled: trivy");
    expect(values).toEqual({ tools_enabled: "trivy" });
    expect(warnings).toEqual([expect.stringContaining('unrecognised key "nope"')]);
  });

  it("warns and skips a value of the wrong shape (a mapping)", () => {
    const { values, warnings } = parseInfraweaverConfig("tools_enabled:\n  a: 1");
    expect(values).toEqual({});
    expect(warnings).toEqual([expect.stringContaining("expected a string or a list")]);
  });

  it("ignores blank list entries, dropping the key when nothing remains", () => {
    const { values } = parseInfraweaverConfig("allowed_paths:\n  - ''\n  - '   '");
    expect(values.allowed_paths).toBeUndefined();
  });

  it("treats an empty / comment-only file as a valid no-op", () => {
    expect(parseInfraweaverConfig("# just a comment\n")).toEqual({
      values: {},
      warnings: [],
    });
    expect(parseInfraweaverConfig("")).toEqual({ values: {}, warnings: [] });
  });

  it("warns on malformed YAML instead of throwing", () => {
    const { values, warnings } = parseInfraweaverConfig("tools_enabled: [unterminated");
    expect(values).toEqual({});
    expect(warnings).toEqual([expect.stringContaining("not valid YAML")]);
  });

  it("warns when the document is a list, not a mapping", () => {
    const { values, warnings } = parseInfraweaverConfig("- trivy\n- checkov");
    expect(values).toEqual({});
    expect(warnings).toEqual([expect.stringContaining("must be a YAML mapping")]);
  });
});

describe("parseInfraweaverConfig (json)", () => {
  it("reads recognised keys from a JSON object (scalars and arrays)", () => {
    const { values, warnings } = parseInfraweaverConfig(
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
    const { values, warnings } = parseInfraweaverConfig(
      JSON.stringify({ nope: 1, scan_scope: "diff" }),
      "json",
    );
    expect(values).toEqual({ scan_scope: "diff" });
    expect(warnings).toEqual([expect.stringContaining(".infraweaver.json")]);
  });

  it("warns on malformed JSON instead of throwing", () => {
    const { values, warnings } = parseInfraweaverConfig("{ not valid json", "json");
    expect(values).toEqual({});
    expect(warnings).toEqual([expect.stringContaining("not valid JSON")]);
  });

  it("warns when the JSON document is an array, not an object", () => {
    const { values, warnings } = parseInfraweaverConfig(JSON.stringify(["trivy"]), "json");
    expect(values).toEqual({});
    expect(warnings).toEqual([expect.stringContaining("must be a JSON object")]);
  });

  it("treats an empty JSON file as a valid no-op (would otherwise throw)", () => {
    expect(parseInfraweaverConfig("", "json")).toEqual({
      values: {},
      warnings: [],
    });
    expect(parseInfraweaverConfig("   \n", "json")).toEqual({
      values: {},
      warnings: [],
    });
  });
});

describe("loadInfraweaverConfig", () => {
  const dirs: string[] = [];
  const makeDir = (files: Record<string, string>): string => {
    const dir = mkdtempSync(join(tmpdir(), "infraweaver-cfg-"));
    dirs.push(dir);
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    return dir;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("reads a .infraweaver.yml from the given dir", () => {
    const dir = makeDir({
      ".infraweaver.yml": "tools_enabled: tflint\nscan_scope: diff",
    });
    expect(loadInfraweaverConfig(dir)).toEqual({
      tools_enabled: "tflint",
      scan_scope: "diff",
    });
  });

  it("falls back to the .yaml spelling", () => {
    const dir = makeDir({ ".infraweaver.yaml": "severity_threshold: high" });
    expect(loadInfraweaverConfig(dir)).toEqual({ severity_threshold: "high" });
  });

  it("reads a .infraweaver.json from the given dir", () => {
    const dir = makeDir({
      ".infraweaver.json": JSON.stringify({
        tools_enabled: "tflint",
        scan_scope: "diff",
      }),
    });
    expect(loadInfraweaverConfig(dir)).toEqual({
      tools_enabled: "tflint",
      scan_scope: "diff",
    });
  });

  it("prefers .infraweaver.json over .infraweaver.yml when both exist", () => {
    const dir = makeDir({
      ".infraweaver.json": JSON.stringify({ scan_scope: "diff" }),
      ".infraweaver.yml": "scan_scope: full",
    });
    expect(loadInfraweaverConfig(dir)).toEqual({ scan_scope: "diff" });
  });

  it("returns {} when no config file is present", () => {
    const dir = makeDir({ "main.tf": "" });
    expect(loadInfraweaverConfig(dir)).toEqual({});
  });
});
