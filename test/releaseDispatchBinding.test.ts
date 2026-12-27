/**
 * The `workflow_dispatch` recovery lever must publish only what a normal release
 * would have: a real tag, on main, with a GitHub Release. `tag` is free text, so
 * without that binding a branch named `vX.Y.Z` whose package.json matches would be
 * built and published by main's workflow, in the job that holds the OIDC and PAT
 * credentials. Like releaseProvenance.test.ts this reads the workflow as text.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const workflow = readFileSync(join(repoRoot, ".github", "workflows", "release.yml"), "utf8");

/** The text of one top-level job, up to the next job (two-space indent key) or EOF. */
function job(name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  expect(start, `job ${name} must exist`).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

describe("release.yml dispatch binding", () => {
  const verify = job("verify");
  const build = job("build");
  const publish = job("publish");

  it("checks out the dispatched name as a tag, never as a branch", () => {
    expect(verify).toMatch(/ref:.*refs\/tags\/\{0\}.*inputs\.tag/);
    expect(verify).toMatch(/fetch-depth:\s*0/);
  });

  it("requires the dispatched tag to be a version tag on main with a Release", () => {
    expect(verify).toMatch(/\^v\[0-9\]\+/);
    expect(verify).toContain("git merge-base --is-ancestor HEAD origin/main");
    expect(verify).toContain('gh release view "$TAG_NAME"');
  });

  it("hands the verified commit to build, which builds that SHA not a name", () => {
    expect(verify).toMatch(
      /outputs:\s*\n(?:\s*#.*\n)*\s*sha:\s*\$\{\{\s*steps\.\w+\.outputs\.sha\s*\}\}/,
    );
    const checkout = build.slice(build.indexOf("actions/checkout"));
    const ref = checkout.match(/ref:\s*(.+)/)?.[1] ?? "";
    expect(ref).toContain("needs.verify.outputs.sha");
    expect(ref).not.toContain("inputs.tag");
    // publish checks out nothing: it only handles what build produced from that SHA.
    expect(publish).not.toContain("actions/checkout");
    expect(publish).toContain("build");
  });

  it("signs and publishes nothing until the tests pass on the verified commit", () => {
    const tests = job("tests");
    expect(tests).toContain("uses: $/.github/workflows/test.yml");
    expect(tests).toMatch(/ref: \$\{\{ needs\.verify\.outputs\.sha \}\}/);
    expect(job("sign")).toMatch(/needs: \[.*\btests\b.*\]/);
    expect(publish).toMatch(/needs: \[.*\bsign\b.*\]/);
  });

  it("moves a float tag only when the released tag is the newest in its line", () => {
    // A recovery dispatch of an older tag must not roll `v0` / `v0.N` back: each float moves
    // only when the tag is the highest released x.y.z tag in that scope.
    const step = publish.slice(publish.indexOf("Move the major + minor float tags"));
    expect(step).toContain("git/matching-refs/tags/v");
    expect(step).toContain("sort -V");
    expect(step).toMatch(/\[ "\$newest" != "\$TAG_NAME" \]/);
    expect(step).toMatch(/move_if_newest "v\$\{major\}"/);
    expect(step).toMatch(/move_if_newest "v\$\{major\}\.\$\{minor\}"/);
    // the PATCH/POST calls sit inside the guarded function, never in an unconditional loop.
    expect(step).not.toMatch(/for float in/);
  });
});
