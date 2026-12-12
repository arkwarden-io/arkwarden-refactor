import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ActionInputRow,
  type ActionOutputRow,
  actionRows,
  parseUiActionPin,
  renderUiActionConfig,
  resolveReleasedAction,
  UI_ACTION_PATH,
  UI_MANIFEST_PATH,
} from "../scripts/generate-ui-inputs.ts";
import { describeWithSibling } from "./siblings.ts";

// Drift guard for the arkwarden-cloud website's action-inputs data module. The
// website is a separate, independently-deployed repo, so this test only runs
// when it's checked out as a sibling (../arkwarden-cloud) — i.e. local dev, where
// action.yml is actually edited, and in CI, which checks the sibling out and sets
// CROSS_REPO_REQUIRED=1 (a missing sibling is then a failure, not a skip). Without
// either it SKIPS, and the report says so.
// Failing here means: run `pnpm docs:ui-inputs` and commit the arkwarden-cloud file.
//
// This compares the DATA the module exports, not the file's bytes. The website
// repo formats the generated file with its own Prettier setup, which reflows the
// long description strings; that is not drift, and asserting on it produced a
// permanently-red guard that told us nothing about whether the table was
// correct. What matters is that the website lists exactly the inputs and outputs
// action.yml declares, in order, with the same text.

describeWithSibling("arkwarden-cloud generated-manifest.ts", UI_MANIFEST_PATH, () => {
  it("declares exactly the inputs and outputs action.yml does", async () => {
    // Dynamic, URL-form import: the path is outside this project and contains
    // Next.js route segments ([locale], (marketing)), so it can't be a static
    // specifier — and a static one would break the whole file in CI, where the
    // sibling doesn't exist.
    const committed = (await import(pathToFileURL(UI_MANIFEST_PATH).href)) as {
      ACTION_INPUTS: ActionInputRow[];
      ACTION_OUTPUTS: ActionOutputRow[];
    };
    const expected = actionRows();

    expect(
      committed.ACTION_INPUTS,
      "arkwarden-cloud action-inputs manifest is stale — run `pnpm docs:ui-inputs` and commit the arkwarden-cloud file.",
    ).toEqual(expected.inputs);
    expect(
      committed.ACTION_OUTPUTS,
      "arkwarden-cloud action-outputs manifest is stale — run `pnpm docs:ui-inputs` and commit the arkwarden-cloud file.",
    ).toEqual(expected.outputs);
  });
});

// The same sibling also pins this Action by commit in `src/config/action.ts` (`ACTION_REF`),
// which generated workflows and docs use. It must name the commit of the latest released
// version: `pnpm docs:ui-inputs` rewrites it after a release. With no tag to resolve (shallow
// clone, no tags, release PR not tagged yet) there is nothing to compare against, so it skips.
describeWithSibling("arkwarden-cloud Action pin", UI_ACTION_PATH, () => {
  it("pins the commit of the latest released version", (ctx) => {
    const release = resolveReleasedAction();
    if ("skip" in release) ctx.skip(`Action pin not compared: ${release.skip}`);
    else {
      const pin = parseUiActionPin(readFileSync(UI_ACTION_PATH, "utf8"));
      expect(
        pin,
        "arkwarden-cloud src/config/action.ts has no ACTION_COMMIT / ACTION_VERSION",
      ).not.toBeNull();
      expect(
        pin,
        "arkwarden-cloud Action pin is stale — run `pnpm docs:ui-inputs` and commit the arkwarden-cloud file.",
      ).toEqual({ commit: release.commit, version: `v${release.version}` });
    }
  });
});

describe("Action pin rewrite", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const tmp = () => {
    const dir = mkdtempSync(join(tmpdir(), "ui-action-pin-"));
    dirs.push(dir);
    return dir;
  };

  // the shape of arkwarden-cloud src/config/action.ts; ${...} is source text there, not a template here
  const dollar = "$";
  const refLine = `export const ACTION_REF = \`${dollar}{ACTION_REPO}@${dollar}{ACTION_COMMIT} # ${dollar}{ACTION_VERSION}\`;`;
  const uiSource = [
    "/**",
    " * Pinned to a release commit. `v0.3.14` is the commit the `v0.3` tag points at.",
    " */",
    'export const ACTION_REPO = "arkwarden-io/arkwarden-refactor";',
    'export const ACTION_COMMIT = "fba8f92c1f0465892ec55a39da655b2e211b6941";',
    'export const ACTION_VERSION = "v0.3.14";',
    refLine,
    "",
  ].join("\n");
  const release = { version: "0.4.0", commit: "a".repeat(40) };

  it("moves the commit and version and leaves the rest of the file alone", () => {
    const next = renderUiActionConfig(uiSource, release);
    expect(parseUiActionPin(next)).toEqual({ commit: release.commit, version: "v0.4.0" });
    expect(next).toContain("`v0.4.0` is the commit the `v0.4` tag points at");
    expect(next).toContain(refLine);
    expect(renderUiActionConfig(next, release)).toBe(next);
  });

  it("refuses a file that no longer declares the pin constants", () => {
    expect(() => renderUiActionConfig("export const ACTION_REF = 'x';\n", release)).toThrow(
      /no longer declares/,
    );
  });

  it("writes into a temp copy, never a real UI clone", () => {
    const file = join(tmp(), "action.ts");
    writeFileSync(file, uiSource);
    writeFileSync(file, renderUiActionConfig(readFileSync(file, "utf8"), release));
    expect(parseUiActionPin(readFileSync(file, "utf8"))?.commit).toBe(release.commit);
  });

  it("resolves the commit its release tag points at", () => {
    const dir = tmp();
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd: dir,
        encoding: "utf8",
      }).trim();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2.3" }));
    git("init", "-q");
    git("add", "package.json");
    git("commit", "-q", "-m", "release");
    const commit = git("rev-parse", "HEAD");
    git("tag", "-a", "-m", "v1.2.3", "v1.2.3");
    expect(resolveReleasedAction(dir)).toEqual({ version: "1.2.3", commit });
  });

  it("resolves the release commit in a SHA-256 repository", () => {
    const dir = tmp();
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd: dir,
        encoding: "utf8",
      }).trim();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "2.0.0" }));
    git("init", "-q", "--object-format=sha256");
    git("add", "package.json");
    git("commit", "-q", "-m", "release");
    const commit = git("rev-parse", "HEAD");
    git("tag", "-a", "-m", "v2.0.0", "v2.0.0");
    expect(commit).toMatch(/^[0-9a-f]{64}$/);
    expect(resolveReleasedAction(dir)).toEqual({ version: "2.0.0", commit });
  });

  it("skips, saying why, when the tag is missing or the version is not plain", () => {
    const dir = tmp();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "9.9.9" }));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    expect(resolveReleasedAction(dir)).toEqual({
      skip: expect.stringMatching(/tag v9\.9\.9 does not resolve/),
    });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.0.0-rc.1" }));
    expect(resolveReleasedAction(dir)).toEqual({ skip: expect.stringMatching(/plain x\.y\.z/) });
  });
});
