import { describe, expect, it } from "vitest";
import { normalizeExtends, resolvePresets, TERRAMEND_PRESETS } from "#app/utils/presets";
import { parseTerramendConfig } from "#app/utils/terramendConfig";

describe("resolvePresets", () => {
  it("resolves a known preset to its bundle", () => {
    const { values, warnings } = resolvePresets(["terramend:recommended"]);
    expect(warnings).toEqual([]);
    expect(values).toEqual(TERRAMEND_PRESETS["terramend:recommended"]);
  });

  it("later preset wins over earlier on overlapping keys", () => {
    const { values } = resolvePresets(["terramend:recommended", "terramend:strict"]);
    // strict sets severity_threshold low (recommended set medium)
    expect(values.severity_threshold).toBe("low");
    expect(values.grouping).toBe("rule");
  });

  it("warns and skips an unknown preset", () => {
    const { values, warnings } = resolvePresets(["terramend:nope"]);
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

describe("parseTerramendConfig with extends", () => {
  it("applies a preset, with the file's own keys overriding it", () => {
    const raw = ["extends: [terramend:strict]", "severity_threshold: high", "grouping: file"].join(
      "\n",
    );
    const { values, warnings } = parseTerramendConfig(raw, "yaml");
    expect(warnings).toEqual([]);
    // strict would set severity_threshold low + grouping rule + tools all, but the
    // file's explicit keys win where present; the rest comes from the preset.
    expect(values.severity_threshold).toBe("high"); // file override
    expect(values.grouping).toBe("file"); // file override
    expect(values.tools_enabled).toBe("all"); // from the preset, not overridden
    expect(values.autonomy_threshold).toBe("medium"); // from the preset
  });

  it("works via the JSON form too", () => {
    const raw = JSON.stringify({ extends: ["terramend:ukCyberEssentials"] });
    const { values } = parseTerramendConfig(raw, "json");
    expect(values.tools_enabled).toBe("checkov,trivy");
    expect(values.severity_threshold).toBe("low");
  });
});
