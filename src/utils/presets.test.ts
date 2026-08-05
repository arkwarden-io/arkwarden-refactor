import { describe, expect, it } from "vitest";
import {
  normalizeExtends,
  resolvePresets,
  INFRAWEAVER_PRESETS,
} from "#app/utils/presets";
import { parseInfraweaverConfig } from "#app/utils/infraweaverConfig";

describe("resolvePresets", () => {
  it("resolves a known preset to its bundle", () => {
    const { values, warnings } = resolvePresets(["infraweaver:recommended"]);
    expect(warnings).toEqual([]);
    expect(values).toEqual(INFRAWEAVER_PRESETS["infraweaver:recommended"]);
  });

  it("later preset wins over earlier on overlapping keys", () => {
    const { values } = resolvePresets([
      "infraweaver:recommended",
      "infraweaver:strict",
    ]);
    // strict sets severity_threshold low (recommended set medium)
    expect(values.severity_threshold).toBe("low");
    expect(values.grouping).toBe("rule");
  });

  it("warns and skips an unknown preset", () => {
    const { values, warnings } = resolvePresets(["infraweaver:nope"]);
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

describe("parseInfraweaverConfig with extends", () => {
  it("applies a preset, with the file's own keys overriding it", () => {
    const raw = [
      "extends: [infraweaver:strict]",
      "severity_threshold: high",
      "grouping: file",
    ].join("\n");
    const { values, warnings } = parseInfraweaverConfig(raw, "yaml");
    expect(warnings).toEqual([]);
    // strict would set severity_threshold low + grouping rule + tools all, but the
    // file's explicit keys win where present; the rest comes from the preset.
    expect(values.severity_threshold).toBe("high"); // file override
    expect(values.grouping).toBe("file"); // file override
    expect(values.tools_enabled).toBe("all"); // from the preset, not overridden
    expect(values.autonomy_threshold).toBe("medium"); // from the preset
  });

  it("works via the JSON form too", () => {
    const raw = JSON.stringify({ extends: ["infraweaver:ukCyberEssentials"] });
    const { values } = parseInfraweaverConfig(raw, "json");
    expect(values.tools_enabled).toBe("checkov,trivy");
    expect(values.severity_threshold).toBe("low");
  });
});
