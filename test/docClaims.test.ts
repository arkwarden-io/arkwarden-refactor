// SPDX-License-Identifier: AGPL-3.0-or-later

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
    const tag = /^FROM ubuntu:(\d+\.\d+)@sha256:/m.exec(read("Dockerfile"))?.[1];
    expect(tag).toBeDefined();
    expect(read("SECURITY.md")).toContain(`ubuntu:${tag}`);
  });

  it("tells consumers to pin a minor float that exists (never ahead of the released minor)", () => {
    const minor = Number(/^\d+\.(\d+)\./.exec(pkg.version)?.[1]);
    const files = ["SECURITY.md", "CONTRIBUTING.md", "AGENTS.md", ".github/COMMIT_CONVENTION.md"];
    let pins = 0;
    for (const file of files) {
      const text = read(file);
      for (const m of text.matchAll(/arkwarden-refactor@v0\.(\d+)\b|`@v0\.(\d+)`/g)) {
        // the two forms capture in different groups
        const n = m[1] ?? m[2];
        expect(n, `${file}: ${m[0]}`).toBeDefined();
        expect(Number(n), `${file} pins @v0.${n}`).toBeLessThanOrEqual(minor);
        pins += 1;
      }
    }
    // the backtick form is the one the docs use; a regex that stopped matching it would pass vacuously
    expect(pins).toBeGreaterThan(0);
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
    expect(files).toBe(44);
    expect(read("AGENTS.md")).toContain("forty-four");
    expect(read("ASSURANCE_CASE.md")).toContain("forty-four");
    expect(read("ASSURANCE_CASE.md")).not.toMatch(/twelve modules|twenty-six security/);
  });
});
