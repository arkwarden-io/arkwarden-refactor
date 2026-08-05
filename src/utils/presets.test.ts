import { describe, expect, it } from "vitest";
import {
  normalizeExtends,
  resolvePresets,
  INFRAMEND_PRESETS,
} from "#app/utils/presets";
import { parseInframendConfig } from "#app/utils/inframendConfig";

describe("resolvePresets", () => {
  it("resolves a known preset to its bundle", () => {
    const { values, warnings } = resolvePresets(["inframend:recommended"]);
    expect(warnings).toEqual([]);
    expect(values).toEqual(INFRAMEND_PRESETS["inframend:recommended"]);
  });

  it("later preset wins over earlier on overlapping keys", () => {
    const { values } = resolvePresets([
      "inframend:recommended",
      "inframend:strict",
    ]);
    // strict sets severity_threshold low (recommended set medium)
    expect(values.severity_threshold).toBe("low");
    expect(values.grouping).toBe("rule");
  });

  it("warns and skips an unknown preset", () => {
    const { values, warnings } = resolvePresets(["inframend:nope"]);
    expect(values).toEqual({});
    expect(warnings[0]).toContain("unknown preset");
  });
});

describe("normalizeExtends", () => {
  it("accepts a comma/newline string or a list", () => {
    expect(normalizeExtends("a, b\nc")).toEqual(["a", "b", "c"]);
    expect(normalizeExtends(["x", " y "])).toEqual(["x", "y"]);
    expect(normalizeExtends(42)).toEqual([]);
  });
});

describe("parseInframendConfig with extends", () => {
  it("applies a preset, with the file's own keys overriding it", () => {
    const raw = [
      "extends: [inframend:strict]",
      "severity_threshold: high",
      "grouping: file",
    ].join("\n");
    const { values, warnings } = parseInframendConfig(raw, "yaml");
    expect(warnings).toEqual([]);
    // strict would set severity_threshold low + grouping rule + tools all, but the
    // file's explicit keys win where present; the rest comes from the preset.
    expect(values.severity_threshold).toBe("high"); // file override
    expect(values.grouping).toBe("file"); // file override
    expect(values.tools_enabled).toBe("all"); // from the preset, not overridden
    expect(values.autonomy_threshold).toBe("medium"); // from the preset
  });

  it("works via the JSON form too", () => {
    const raw = JSON.stringify({ extends: ["inframend:ukCyberEssentials"] });
    const { values } = parseInframendConfig(raw, "json");
    expect(values.tools_enabled).toBe("checkov,trivy");
    expect(values.severity_threshold).toBe("low");
  });
});
