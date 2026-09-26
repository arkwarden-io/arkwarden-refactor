import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildExplainReport, renderExplainReport } from "#app/commands/explain";

const dirs: string[] = [];

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "iw-explain-"));
  dirs.push(dir);
  for (const [path, body] of Object.entries(files)) writeFileSync(join(dir, path), body);
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const originOf = (report: ReturnType<typeof buildExplainReport>, key: string) =>
  report.keys.find((k) => k.key === key)?.origin;

describe("buildExplainReport — where each value came from", () => {
  it("attributes a key the file sets to the file", () => {
    const dir = repo({ ".infraweaver.yml": "severity_threshold: high\n" });
    expect(originOf(buildExplainReport(dir, "main.tf"), "severity_threshold")).toEqual({
      kind: "file",
      filename: ".infraweaver.yml",
    });
  });

  // the bug this test exists for: the config parser returns presets MERGED with
  // the file's keys, so reading the merged values alone credits the file for
  // everything its preset set
  it("attributes a key only the preset sets to the preset", () => {
    const dir = repo({ ".infraweaver.yml": "extends: [infraweaver:strict]\n" });
    const report = buildExplainReport(dir, "main.tf");
    expect(originOf(report, "grouping")).toEqual({
      kind: "preset",
      preset: "infraweaver:strict",
    });
    expect(report.keys.find((k) => k.key === "grouping")?.value).toBe("rule");
  });

  it("credits the file when it overrides a value its preset also set", () => {
    const dir = repo({
      ".infraweaver.yml": "extends: [infraweaver:strict]\nseverity_threshold: high\n",
    });
    const report = buildExplainReport(dir, "main.tf");
    expect(originOf(report, "severity_threshold")).toEqual({
      kind: "file",
      filename: ".infraweaver.yml",
    });
    expect(report.keys.find((k) => k.key === "severity_threshold")?.value).toBe("high");
  });

  it("names the LAST preset to set a key, matching resolution order", () => {
    const dir = repo({
      ".infraweaver.yml": "extends: [infraweaver:strict, infraweaver:recommended]\n",
    });
    expect(originOf(buildExplainReport(dir, "main.tf"), "severity_threshold")).toEqual({
      kind: "preset",
      preset: "infraweaver:recommended",
    });
  });

  // the parser warns and SKIPS an unusable value, leaving the preset's in place —
  // crediting the file for it would misattribute the very value the warning is about
  it("credits the preset when the file's own value failed validation", () => {
    const dir = repo({
      ".infraweaver.yml": [
        "extends: [infraweaver:strict]",
        "severity_threshold:",
        "  nested: mapping",
      ].join("\n"),
    });
    const report = buildExplainReport(dir, "main.tf");
    expect(originOf(report, "severity_threshold")).toEqual({
      kind: "preset",
      preset: "infraweaver:strict",
    });
    // and the reader is told why
    expect(report.warnings.join(" ")).toMatch(/severity_threshold/);
  });

  it("reports an unset key as unset rather than inventing the engine default", () => {
    const dir = repo({ ".infraweaver.yml": "severity_threshold: high\n" });
    const report = buildExplainReport(dir, "main.tf");
    expect(originOf(report, "module_catalogue")).toEqual({ kind: "unset" });
    expect(report.keys.find((k) => k.key === "module_catalogue")?.value).toBeUndefined();
  });

  it("works with no config file at all", () => {
    const report = buildExplainReport(repo({}), "main.tf");
    expect(report.configFile).toBeUndefined();
    expect(report.keys.every((k) => k.origin.kind === "unset")).toBe(true);
  });

  it("reads .infraweaver.json too", () => {
    const dir = repo({ ".infraweaver.json": JSON.stringify({ severity_threshold: "low" }) });
    expect(originOf(buildExplainReport(dir, "main.tf"), "severity_threshold")).toEqual({
      kind: "file",
      filename: ".infraweaver.json",
    });
  });

  it("surfaces an unknown preset as a warning instead of failing", () => {
    const dir = repo({ ".infraweaver.yml": "extends: [infraweaver:nope]\n" });
    const report = buildExplainReport(dir, "main.tf");
    expect(report.warnings.join(" ")).toMatch(/unknown preset/);
    // once — the config parser already carries the preset warnings
    expect(report.warnings.filter((w) => /unknown preset/.test(w))).toHaveLength(1);
  });
});

describe("buildExplainReport — the path verdict", () => {
  it("answers whether the path is writable and whether it is protected", () => {
    const dir = repo({
      ".infraweaver.yml": "allowed_paths: env/**/*.tf\nprotected_paths: env/prod/**\n",
    });
    const inside = buildExplainReport(dir, "env/prod/main.tf").path;
    expect(inside).toMatchObject({ allowed: true, protected: true, terraform: true });
    const outside = buildExplainReport(dir, "modules/vpc/main.tf").path;
    expect(outside).toMatchObject({ allowed: false, protected: false, terraform: true });
  });

  it("says the repo set no globs rather than guessing the default", () => {
    expect(buildExplainReport(repo({}), "main.tf").path.allowed).toBeUndefined();
  });

  it("normalises an absolute path against the repo root", () => {
    const dir = repo({});
    expect(buildExplainReport(dir, join(dir, "env", "main.tf")).path.path).toBe("env/main.tf");
  });

  // a `./` prefix is how a shell hands a relative path over; the run's findings
  // carry the bare repo-relative form, so the verdict must not depend on it
  it("gives a ./-prefixed path the same verdict as the bare one", () => {
    const dir = repo({
      ".infraweaver.yml": [
        "allowed_paths: env/**/*.tf",
        "protected_paths: env/prod/**",
        "suppressions:",
        "  - rule: trivy:AVD-AWS-0088",
        "    reason: public by design",
        "    paths: [env/prod/**]",
      ].join("\n"),
    });
    const report = buildExplainReport(dir, "./env/prod/main.tf");
    expect(report.path).toMatchObject({ path: "env/prod/main.tf", allowed: true, protected: true });
    expect(report.suppressions.map((s) => s.entry.rule)).toEqual(["trivy:AVD-AWS-0088"]);
  });

  it("classifies the IaC language from the path alone", () => {
    const dir = repo({});
    expect(buildExplainReport(dir, "main.tf").path.language).toBe("terraform");
    expect(buildExplainReport(dir, "Dockerfile").path.language).toBe("dockerfile");
    expect(buildExplainReport(dir, "README.md").path.language).toBeUndefined();
  });
});

describe("buildExplainReport — suppressions", () => {
  const policy = [
    "suppressions:",
    "  - rule: trivy:AVD-AWS-0088",
    "    reason: public by design",
    "    paths:",
    "      - env/prod/**",
    "    expires: 2020-01-01",
    "  - rule: checkov:CKV_AWS_1",
    "    reason: repo-wide waiver",
  ].join("\n");

  it("lists only the entries whose globs match this path", () => {
    const dir = repo({ ".infraweaver.yml": policy });
    const matched = buildExplainReport(dir, "env/prod/main.tf").suppressions;
    expect(matched.map((s) => s.entry.rule).sort()).toEqual([
      "checkov:CKV_AWS_1",
      "trivy:AVD-AWS-0088",
    ]);
    // the path-scoped one does not reach a file outside its glob
    const elsewhere = buildExplainReport(dir, "modules/vpc/main.tf").suppressions;
    expect(elsewhere.map((s) => s.entry.rule)).toEqual(["checkov:CKV_AWS_1"]);
  });

  // the question a person actually arrives with: why has my waiver stopped working
  it("marks an expired waiver as expired", () => {
    const dir = repo({ ".infraweaver.yml": policy });
    const matched = buildExplainReport(dir, "env/prod/main.tf", new Date("2026-01-01"));
    const expired = matched.suppressions.find((s) => s.entry.rule === "trivy:AVD-AWS-0088");
    expect(expired?.expired).toBe(true);
    expect(matched.suppressions.find((s) => s.entry.rule === "checkov:CKV_AWS_1")?.expired).toBe(
      false,
    );
  });

  it("does not call a waiver expired before its expiry date", () => {
    const dir = repo({ ".infraweaver.yml": policy });
    const matched = buildExplainReport(dir, "env/prod/main.tf", new Date("2019-06-01"));
    expect(matched.suppressions.find((s) => s.entry.rule === "trivy:AVD-AWS-0088")?.expired).toBe(
      false,
    );
  });

  // the run waives THROUGH the expiry date; calling it expired on that day would
  // send the reader hunting for a fault the run does not have
  it("still treats a waiver as live on its expiry date", () => {
    const dir = repo({ ".infraweaver.yml": policy });
    const expiredOf = (now: string) =>
      buildExplainReport(dir, "env/prod/main.tf", new Date(now)).suppressions.find(
        (s) => s.entry.rule === "trivy:AVD-AWS-0088",
      )?.expired;
    expect(expiredOf("2020-01-01T15:00:00Z")).toBe(false);
    expect(expiredOf("2020-01-02T00:00:00Z")).toBe(true);
  });
});

describe("renderExplainReport", () => {
  it("shows the origin beside every value and flags an expired waiver", () => {
    const dir = repo({
      ".infraweaver.yml": [
        "extends: [infraweaver:strict]",
        "allowed_paths: env/**/*.tf",
        "suppressions:",
        "  - rule: trivy:AVD-AWS-0088",
        "    reason: public by design",
        "    paths: [env/prod/**]",
        "    expires: 2020-01-01",
      ].join("\n"),
    });
    const text = renderExplainReport(
      buildExplainReport(dir, "env/prod/main.tf", new Date("2026-01-01")),
    );
    expect(text).toContain("extends: infraweaver:strict");
    expect(text).toContain(".infraweaver.yml");
    expect(text).toContain("EXPIRED");
    // the base-ref caveat is load-bearing: this command explains the checkout
    expect(text).toMatch(/BASE ref/);
  });

  // a resource-scoped entry waives only the blocks it names; showing just its
  // (empty) path scope read as a waiver over the whole repo
  it("shows the resources a resource-scoped entry is limited to", () => {
    const dir = repo({
      ".infraweaver.yml": [
        "suppressions:",
        "  - rule: checkov:CKV_AWS_18",
        "    reason: access logs bucket",
        "    resources: [aws_s3_bucket.logs]",
      ].join("\n"),
    });
    const text = renderExplainReport(buildExplainReport(dir, "main.tf"));
    expect(text).toContain("repo-wide; resources: aws_s3_bucket.logs");
  });

  // the config is the tree's own, and an ANSI escape or a carriage return in
  // it can repaint the terminal lines around it
  it("strips control characters from repo-controlled strings", () => {
    const dir = repo({
      ".infraweaver.json": JSON.stringify({
        protected_paths: "a\u001b[2K\u001b[1Ab",
        suppressions: [
          {
            rule: "checkov:CKV_AWS_1\u009b",
            reason: "looks fine\r  reason: reviewed by security\nsecond line",
          },
        ],
      }),
    });
    const text = renderExplainReport(buildExplainReport(dir, "main.tf"));
    const controls = [...text].filter((ch) => {
      const code = ch.charCodeAt(0);
      return (code < 0x20 && ch !== "\n" && ch !== "\t") || (code >= 0x7f && code <= 0x9f);
    });
    expect(controls).toEqual([]);
    expect(text).toMatch(/reason: looks fine +reason: reviewed by security second line/);
    expect(text).toContain("a[2K[1Ab");
  });

  it("says so plainly when nothing matches", () => {
    const text = renderExplainReport(buildExplainReport(repo({}), "main.tf"));
    expect(text).toContain("suppressions matching this path: none");
    expect(text).toContain("config: none found");
  });
});
