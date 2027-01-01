// SPDX-License-Identifier: AGPL-3.0-only

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/**
 * Facts the policy documents state about the release, kept equal to the files that decide them.
 * SECURITY.md named an npm package that does not exist, a base image the Dockerfile no longer
 * uses and a `@v0.3` pin for a line that was never released; a consumer following it fails.
 */
describe("SECURITY.md and the contributor docs match the repo", () => {
  const pkg = JSON.parse(read("package.json")) as { name: string; version: string };

  it("names the real npm package", () => {
    expect(pkg.name).toBe("@arkwarden/refactor");
    expect(read("SECURITY.md")).toMatch(new RegExp(`to npm as \`${pkg.name}\``));
  });

  it("names the Dockerfile's base image tag", () => {
    const tag = /^FROM (?:public\.ecr\.aws\/docker\/library\/)?ubuntu:(\d+\.\d+)@sha256:/m.exec(
      read("Dockerfile"),
    )?.[1];
    expect(tag).toBeDefined();
    expect(read("SECURITY.md")).toContain(`ubuntu:${tag}`);
  });

  it("states one mutation-module count, and it matches the Stryker configs", () => {
    const names = ["stryker.config.json", "stryker.command.config.json"].map(
      (f) => (JSON.parse(read(f)) as { mutate: string[] }).mutate,
    );
    expect(names[1]).toEqual(names[0]);
    const entries = names[0] ?? [];
    // a glob counts as the source files it matches, which is how the docs count; an exclusion
    // (`!src/**/*.test.ts`) removes test files, which no glob counts anyway
    const files = entries.reduce((n, e) => {
      if (e.startsWith("!")) return n;
      if (!e.includes("*")) return n + 1;
      const dir = e.slice(0, e.lastIndexOf("/"));
      const matches = readdirSync(new URL(`../${dir}`, import.meta.url)).filter(
        (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
      );
      return n + matches.length;
    }, 0);
    expect(files).toBe(45);
    expect(read("docs/mutation-testing.md")).toContain("forty-five");
    expect(read("ASSURANCE_CASE.md")).toContain("forty-five");
    expect(read("ASSURANCE_CASE.md")).not.toMatch(/twelve modules|twenty-six security/);
  });
});

/**
 * Every example names the exact released version. A float tag (`@v0.2`) would run whatever it is
 * moved to beside the reader's model key. The release PR writes the new version into each marked
 * line of the files in `extra-files`, so a pin nobody listed would go stale: both are asserted.
 * The CHANGELOG, which release-please writes, keeps the old pins.
 */
describe("user-facing version pins name the current release line", () => {
  const pkg = JSON.parse(read("package.json")) as { version: string };
  const [, minorText, patchText] = /^\d+\.(\d+)\.(\d+)/.exec(pkg.version) ?? [];
  const minor = Number(minorText);
  // release-please bumps package.json inside the release PR, before the new float exists, so at
  // x.N.0 the previous minor still passes; from x.N.1 on, the pins must have moved.
  const allowed = Number(patchText) === 0 ? [minor, minor - 1] : [minor];

  const walk = (dir: string): string[] =>
    readdirSync(new URL(`../${dir}/`, import.meta.url), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`],
    );
  const rootDocs = readdirSync(new URL("../", import.meta.url)).filter(
    (f) => f.endsWith(".md") && f !== "CHANGELOG.md" && f !== "THIRD_PARTY_NOTICES.md",
  );
  const files = [...rootDocs, ...walk("docs"), ...walk("examples"), ...walk(".github")].filter(
    (f) => /\.(md|ya?ml)$/.test(f),
  );

  it("scans the files it is meant to", () => {
    expect(files).toContain("README.md");
    expect(files).toContain("docs/i18n/README.de.md");
    expect(files).toContain("examples/remediate-advanced.yml");
    expect(files).toContain(".github/ISSUE_TEMPLATE/bug_report.yml");
    expect(files).not.toContain("CHANGELOG.md");
  });

  it("pins the Action at the exact released version, on a line the release PR updates", () => {
    const config = JSON.parse(read("release-please-config.json")) as {
      packages: Record<string, { "extra-files": string[] }>;
    };
    const updated = config.packages["."]?.["extra-files"] ?? [];
    let pins = 0;
    for (const file of files) {
      for (const line of read(file).split("\n")) {
        const ref = /uses: arkwarden-io\/arkwarden-refactor@(\S+)/.exec(line)?.[1];
        // a commit SHA, or the `<sha>` placeholder, is the other form the README documents
        if (!ref || /^([0-9a-f]{40,64}|<.*)$/.test(ref.replace(/`.*$/, ""))) continue;
        expect(ref, `${file}: ${line.trim()}`).toBe(`v${pkg.version}`);
        expect(line, file).toContain("# x-release-please-version");
        expect(updated, `${file} is not in extra-files`).toContain(file);
        pins += 1;
      }
    }
    // a regex that stopped matching would pass vacuously
    expect(pins).toBeGreaterThan(40);
  });

  it("lists no file in extra-files that has nothing to update", () => {
    const config = JSON.parse(read("release-please-config.json")) as {
      packages: Record<string, { "extra-files": string[] }>;
    };
    for (const file of config.packages["."]?.["extra-files"] ?? []) {
      expect(read(file), file).toContain("x-release-please-version");
    }
  });

  it("pins the CLI tarball at the current minor, with a sha512 integrity of the npm shape", () => {
    let pairs = 0;
    for (const file of files) {
      const text = read(file);
      for (const m of text.matchAll(/ARKWARDEN_CLI_VERSION: "(\d+)\.(\d+)\.(\d+)"/g)) {
        expect(allowed, `${file}: CLI ${m[0]}`).toContain(Number(m[2]));
        pairs += 1;
      }
      for (const m of text.matchAll(/ARKWARDEN_CLI_INTEGRITY: "([^"]*)"/g)) {
        // npm's `dist.integrity` for a tarball: sha512, 64 bytes, base64 with one padding pair
        expect(m[1], `${file}: CLI integrity`).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
      }
      const versions = text.match(/ARKWARDEN_CLI_VERSION: "/g)?.length ?? 0;
      const digests = text.match(/ARKWARDEN_CLI_INTEGRITY: "/g)?.length ?? 0;
      expect(digests, `${file}: one integrity per CLI version`).toBe(versions);
    }
    expect(pairs).toBeGreaterThan(0);
  });

  it("does not promise a release that has already shipped", () => {
    for (const file of files) {
      expect(read(file), file).not.toMatch(/first ships in the release after \d/);
    }
  });
});

/** `mode: assess` is deprecated in favour of ArkWarden Scan (owner decision, 14 Dec 2026), not removed. */
describe("the Assess deprecation is stated wherever the mode is documented", () => {
  it.each([
    ["action.yml", /'Assess' is DEPRECATED: ArkWarden Scan/],
    ["README.md", /It is read-only, but it is deprecated: ArkWarden Scan/],
    ["docs/configuration.md", /`mode: assess` is deprecated: ArkWarden Scan/],
  ])("%s", (file, claim) => {
    expect(read(file)).toMatch(claim);
  });

  it("keeps the mode itself: it is still a built-in name", () => {
    expect(read("README.md")).toContain("| **Assess** (deprecated) |");
    expect(read("src/modes/index.ts")).toContain("assessMode(t),");
  });
});

describe("ASSURANCE_CASE.md counts the live scenarios as they are", () => {
  const files = ["agnostic", "crossagent"].flatMap((dir) =>
    readdirSync(new URL(`./${dir}`, import.meta.url)).filter((f) => f.endsWith(".ts")),
  );
  const workflow = read(".github/workflows/security-tests.yml");
  const wired = new Set(
    [...workflow.matchAll(/^\s+test:\s*\[([^\]]+)\]/gm)].flatMap((m) =>
      m[1]!
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  );

  it("states how many there are and how many the workflow runs", () => {
    expect(read("ASSURANCE_CASE.md")).toContain(
      `${files.length} scenarios; the Security tests workflow runs ${wired.size} of them`,
    );
  });
});
