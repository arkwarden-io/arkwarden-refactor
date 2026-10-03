import { describe, expect, it } from "vitest";
import {
  type BaseConfigSource,
  GATE_RELEVANT_CONFIG_KEYS,
  PRESENTATIONAL_CONFIG_KEYS,
  resolveConfigAcrossRefs,
} from "#app/utils/config/baseRefConfig";
import {
  INFRAWEAVER_CONFIG_KEYS,
  type InfraweaverFileValues,
} from "#app/utils/config/infraweaverConfig";

/** A stubbed base-ref read, so these tests need no git repo. */
const base =
  (yaml: string): (() => BaseConfigSource) =>
  () => ({ kind: "file", ref: "origin/main", raw: yaml, format: "yaml" });
const noFile: () => BaseConfigSource = () => ({
  kind: "absent",
  ref: "origin/main",
});
const unreadable: () => BaseConfigSource = () => ({ kind: "unavailable" });

function resolve(
  headValues: InfraweaverFileValues,
  readBase: () => BaseConfigSource,
  baseRef: string | undefined = "main",
) {
  return resolveConfigAcrossRefs({
    cwd: "/repo",
    headValues,
    baseRef,
    readBase,
  });
}

describe("gate-key classification", () => {
  it("classifies EVERY config key exactly once — a new key can't default to PR-controllable", () => {
    // The whole control depends on this partition being total. A key added to
    // INFRAWEAVER_CONFIG_KEYS without a decision here would silently be readable
    // from the PR's own head, which is the bug this module exists to prevent.
    const classified = [...GATE_RELEVANT_CONFIG_KEYS, ...PRESENTATIONAL_CONFIG_KEYS].sort();
    expect(classified).toEqual([...INFRAWEAVER_CONFIG_KEYS].sort());
    expect(new Set(classified).size).toBe(classified.length);
  });
});

describe("resolveConfigAcrossRefs", () => {
  it("is a no-op on a non-PR run — the checked-out ref IS the reviewed state", () => {
    const head = {
      severity_threshold: "critical",
    } satisfies InfraweaverFileValues;
    const r = resolveConfigAcrossRefs({
      cwd: "/repo",
      headValues: head,
      baseRef: undefined,
      readBase: base("severity_threshold: low"),
    });
    expect(r.values).toEqual(head);
    expect(r.notes).toEqual([]);
  });

  it("takes the BASE value when a PR raises severity_threshold to hide findings", () => {
    const r = resolve({ severity_threshold: "critical" }, base("severity_threshold: low"));
    expect(r.values.severity_threshold).toBe("low");
    expect(r.notes[0]).toMatch(/severity_threshold/);
    expect(r.notes[0]).toMatch(/cannot relax the gates reviewing it/);
  });

  it("takes the BASE review_comment_limit — a PR cannot fold its own findings out of the diff", () => {
    const r = resolve({ review_comment_limit: "1" }, base("review_comment_limit: 25"));
    expect(r.values.review_comment_limit).toBe("25");
    expect(r.notes[0]).toMatch(/review_comment_limit/);
  });

  it("DROPS a gate key the PR introduces when the base sets none", () => {
    // The dangerous shape: no policy on main, a permissive one added by the PR.
    const r = resolve({ allowed_paths: "**/*" }, noFile);
    expect(Object.hasOwn(r.values, "allowed_paths")).toBe(false);
    expect(r.notes[0]).toMatch(/allowed_paths/);
  });

  it("restores a gate key the PR DELETED from the file", () => {
    const r = resolve({}, base("required_controls: A1.1\nseverity_threshold: low"));
    expect(r.values.required_controls).toBe("A1.1");
    expect(r.values.severity_threshold).toBe("low");
  });

  it("keeps presentational keys from the PR's own head", () => {
    const r = resolve(
      { language: "de", grouping: "rule", module_catalogue: "acme/vpc/aws" },
      base("language: en\ngrouping: file"),
    );
    expect(r.values.language).toBe("de");
    expect(r.values.grouping).toBe("rule");
    expect(r.values.module_catalogue).toBe("acme/vpc/aws");
    expect(r.notes).toEqual([]);
  });

  it("defers to base even when the PR TIGHTENS — direction is deliberately not inspected", () => {
    // Not because tightening is unsafe, but because "which value applies" must
    // not depend on a per-key stricter/looser judgement we'd have to keep right.
    const r = resolve({ severity_threshold: "low" }, base("severity_threshold: critical"));
    expect(r.values.severity_threshold).toBe("critical");
    expect(r.notes[0]).toMatch(/takes effect once merged/);
  });

  it("says nothing when head and base agree", () => {
    const r = resolve({ tools_enabled: "all" }, base("tools_enabled: all"));
    expect(r.values.tools_enabled).toBe("all");
    expect(r.notes).toEqual([]);
  });

  it("degrades to the head value AND says so when the base ref can't be read", () => {
    // A shallow clone must not turn a hardening measure into an outage — but it
    // must never look like the check ran, either.
    const r = resolve({ allowed_paths: "**/*" }, unreadable);
    expect(r.values.allowed_paths).toBe("**/*");
    expect(r.notes[0]).toMatch(/could not read the base ref/);
    expect(r.notes[0]).toMatch(/fetch-depth: 0/);
  });

  it("stays silent about an unreadable base when the head sets no gate key", () => {
    // Nothing could have been overridden, so a warning would be noise.
    const r = resolve({ language: "de" }, unreadable);
    expect(r.notes).toEqual([]);
  });

  it("never lets a PR-added `extends` preset smuggle a gate key in", () => {
    // `extends` resolves presets into the SAME value map, so a preset is just
    // another way to write the key — and it goes through the same base-ref rule.
    const r = resolve({ severity_threshold: "critical", tools_enabled: "none" }, noFile);
    expect(Object.hasOwn(r.values, "severity_threshold")).toBe(false);
    expect(Object.hasOwn(r.values, "tools_enabled")).toBe(false);
  });
});
