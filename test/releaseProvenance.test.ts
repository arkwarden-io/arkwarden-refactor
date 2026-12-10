/**
 * Guard for our OWN release provenance.
 *
 * "Evidence over trust" is the product's whole pitch, so the release that ships
 * it has to hold to the same standard. `release.yml` signs the SBOM with
 * Ed25519, attests the build (`actions/attest-build-provenance`), and publishes
 * to npm over OIDC trusted publishing. What was missing is what keeps it true: a
 * check that a future edit can't quietly drop a link in that chain.
 *
 * The realistic regression is not "someone deletes the attestation step" — it is
 * someone adding a NEW release asset to `gh release upload` and forgetting to add
 * it to `subject-path`. The result is a release where some artefacts are attested
 * and some are not, which looks fine and is worse than not attesting at all,
 * because nobody re-checks a chain they believe is complete.
 *
 * Two links are gated on `repository.visibility == 'public'`. They were inert while
 * this repo was private (GitHub artifact attestations need Enterprise Cloud on a
 * private repo, and npm has refused `--provenance` from a private source repo since
 * 2023-07-25) and run now that it is public. An inert step is the one nobody notices
 * has rotted, which is why they need a test: they must be correct if visibility flips.
 *
 * This reads the workflow as text rather than parsing YAML: the assertions are
 * about which strings appear in which step, and a parser would add a dependency
 * to check a five-line property.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { CLI_BIN, ENV_PREFIX, PRODUCT_SLUG } from "#app/brand";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const workflow = readFileSync(join(repoRoot, ".github", "workflows", "release.yml"), "utf8");

const SBOM = `${PRODUCT_SLUG}.cdx.json`;

/** The workflow with `#` comment lines dropped — for "must NOT appear" checks. */
const executableLines = workflow
  .split("\n")
  .filter((l) => !l.trimStart().startsWith("#"))
  .join("\n");

/** The executable text of one top-level job (comments dropped), up to the next job or EOF. */
function job(name: string): string {
  const start = executableLines.indexOf(`\n  ${name}:\n`);
  expect(start, `job ${name} must exist`).toBeGreaterThan(-1);
  const rest = executableLines.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

/** Files listed on the `gh release upload` line (and its continuations). */
function releaseAssets(): string[] {
  const start = workflow.indexOf("gh release upload");
  expect(start, "gh release upload step must exist").toBeGreaterThan(-1);
  // the command spans continuation lines; take until the first line that ends
  // without a trailing backslash.
  const parts: string[] = [];
  for (const line of workflow.slice(start).split("\n")) {
    parts.push(line);
    if (!line.trimEnd().endsWith("\\")) break;
  }
  return parts
    .join(" ")
    .split(/\s+/)
    .filter((t) => /\.(json|sig|mjs|js|tgz)$/.test(t));
}

/** Paths inside the `attest-build-provenance` step's `subject-path` block. */
function attestedSubjects(): string[] {
  const step = workflow.indexOf("attest-build-provenance");
  expect(step, "the release must be provenance-attested").toBeGreaterThan(-1);
  const after = workflow.slice(workflow.indexOf("subject-path:", step));
  const out: string[] = [];
  for (const line of after.split("\n").slice(1)) {
    const t = line.trim();
    // the block ends at the next step / comment / key
    if (!t || t.startsWith("- ") || t.startsWith("#") || /^[a-z-]+:/.test(t)) break;
    out.push(t);
  }
  // `publish` attests files it unpacked from the verified tarball (unpacked/package/) and
  // the release assets it downloaded (release-out/); the shipped path is what matters.
  return out.map((t) => t.replace(/^(?:unpacked\/package|release-out)\//, ""));
}

describe("release.yml provenance chain", () => {
  it("attests every artefact it publishes as a release asset", () => {
    // The regression this catches: a new asset added to the release but not to
    // subject-path — a partially-attested release, which reads as a whole one.
    const assets = releaseAssets();
    expect(assets.length, "expected release assets to be listed").toBeGreaterThan(0);
    const attested = attestedSubjects();
    for (const asset of assets) {
      expect(attested, `release asset ${asset} must be provenance-attested`).toContain(asset);
    }
  });

  it("attests the built entrypoints consumers actually execute", () => {
    // The SBOM describes the release; these are the release. Attesting the
    // inventory but not the code would be the wrong half.
    const attested = attestedSubjects();
    for (const dist of ["dist/cli.mjs", "dist/index.js", "dist/internal.js"]) {
      expect(attested).toContain(dist);
    }
  });

  it("attests the shared chunks the entrypoints import", () => {
    // The entrypoints share code through dist/chunk-<hash>.js (code splitting, so the
    // CLI and the library entries no longer each carry a full copy). Attesting only the
    // thin entry files would leave nearly all of the executed code unattested.
    expect(attestedSubjects()).toContain("dist/chunk-*.js");
  });

  it("attests the exact tarball that npm publish ships", () => {
    expect(
      attestedSubjects().some(
        (t) => t.endsWith(".tgz") || t.includes("steps.files.outputs.tarball"),
      ),
    ).toBe(true);
  });

  it("keeps the OIDC + attestation permissions the chain depends on", () => {
    // Dropping either silently disables provenance: the attest step fails soft
    // in some configurations, and npm trusted publishing needs id-token too.
    const publish = job("publish");
    expect(publish).toMatch(/id-token:\s*write/);
    expect(publish).toMatch(/attestations:\s*write/);
  });

  it("keeps install and build out of every job that can mint an OIDC token", () => {
    // Any step of a job holding `id-token: write` can read the OIDC request variables, so a
    // compromised dependency lifecycle script or build tool in that job could mint a token
    // carrying the repo, workflow and npm-environment claims. Install, build, SBOM and
    // signing therefore live in `build` (read-only), and `publish` only verifies, attests
    // and publishes what `build` handed over.
    const jobNames = [...executableLines.matchAll(/\n {2}([a-z][a-z-]*):\n/g)].map(
      (m) => m[1] ?? "",
    );
    expect(jobNames).toEqual(expect.arrayContaining(["build", "publish"]));
    for (const name of jobNames) {
      const body = job(name);
      const hasOidc = /id-token:\s*write/.test(body) || /attestations:\s*write/.test(body);
      if (!hasOidc) continue;
      expect(body, `job ${name} holds OIDC`).not.toMatch(
        /pnpm[ \t]+(install|build|run|exec)|npm[ \t]+(ci|install|run|pack)|actions\/checkout|pnpm\/action-setup/,
      );
    }
    const build = job("build");
    expect(build).not.toMatch(/id-token|attestations|environment:|contents:\s*write/);
    expect(build).toMatch(/pnpm install --frozen-lockfile/);
    expect(build).toMatch(/npm pack --ignore-scripts/);
  });

  it("publishes the checksummed tarball build handed over, not a rebuild", () => {
    const publish = job("publish");
    expect(publish).toContain("needs.build.outputs.sums_sha256");
    expect(publish).toContain("sha256sum --check --strict SHA256SUMS");
    expect(publish).toMatch(/npm publish "\$TARBALL"/);
    expect(publish).not.toMatch(/npm publish --/);
  });

  it("gates the two public-repo-only links on visibility, and only those", () => {
    // The honest shape while private: attestation and `npm publish --provenance`
    // are conditional; everything else in the chain runs on every release. A
    // future edit that drops the condition would fail every release; one that
    // adds a condition elsewhere would silently skip a link.
    const attestStep = workflow.slice(
      workflow.lastIndexOf("- if:", workflow.indexOf("attest-build-provenance")),
      workflow.indexOf("attest-build-provenance"),
    );
    expect(attestStep).toMatch(/repository\.visibility\s*==\s*'public'/);
    expect(workflow).toMatch(
      /if:.*repository\.visibility\s*==\s*'public'[\s\S]{0,200}npm publish[^\n]*--provenance/,
    );
    // ...and the private fallback still publishes, just unattested.
    expect(workflow).toMatch(
      /repository\.visibility\s*!=\s*'public'[\s\S]{0,120}npm publish(?![^\n]*--provenance)/,
    );
  });

  it("uses a long-lived npm credential only as the conditional bootstrap token", () => {
    // An empty NODE_AUTH_TOKEN is still a value, and npm prefers it over OIDC, so a
    // step-level `NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}` silently breaks trusted
    // publishing once the secret is gone. The only allowed form is the one step that
    // writes it to GITHUB_ENV when the secret is non-empty. Comment lines are excluded
    // on purpose: the workflow NAMES both variables in comments telling the next person
    // not to add them back, and a guard that fired on its own warning would be deleted
    // rather than obeyed.
    expect(executableLines).not.toMatch(/NODE_AUTH_TOKEN\s*:/);
    const tokenRefs = executableLines.match(/secrets\.NPM_TOKEN/g) ?? [];
    expect(tokenRefs).toHaveLength(1);
    expect(executableLines).toMatch(/NPM_TOKEN:\s*\$\{\{\s*secrets\.NPM_TOKEN\s*\}\}/);
    expect(executableLines).toMatch(
      /if \[ -n "\$NPM_TOKEN" \]; then[\s\S]{0,120}echo "NODE_AUTH_TOKEN=\$NPM_TOKEN" >> "\$GITHUB_ENV"/,
    );
  });

  it("publishes only from main, through the protected npm environment", () => {
    // The bootstrap token and the npm trusted publisher both live behind the `npm`
    // environment, whose deployment branches are limited to main; the job condition
    // keeps the recovery dispatch on main as well.
    const publish = executableLines.slice(executableLines.indexOf("\n  publish:"));
    expect(publish).toMatch(/\n\s+environment:\s*npm\b/);
    expect(publish).toMatch(/github\.ref == 'refs\/heads\/main'/);
  });

  it("signs the SBOM fail-closed — a release never ships an unsigned inventory", () => {
    // `sign:sbom` aborts when the signing key is unset (--allow-unsigned is the
    // local-only escape hatch); the workflow must not pass that flag. This one
    // is NOT visibility-gated: it is the verification path while private.
    expect(workflow).toMatch(/pnpm run sign:sbom/);
    expect(workflow).not.toMatch(/sign:sbom[^\n]*--allow-unsigned/);
    expect(workflow).toMatch(new RegExp(`${ENV_PREFIX}SIGNING_KEY:\\s*\\$\\{\\{\\s*secrets\\.`));
  });

  it("pins every action it uses to a full commit SHA", () => {
    // A release workflow resolving a float tag is the exact shape of the
    // trivy-action half of the TeamPCP compromise.
    const uses = [...workflow.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1] ?? "");
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) {
      expect(ref, `${ref} must be SHA-pinned`).toMatch(/@[0-9a-f]{40}$/);
    }
  });
});

describe("README documents how to verify a release", () => {
  const readme = readFileSync(join(repoRoot, "README.md"), "utf8");

  it("gives the signature verification commands", () => {
    // A signature nobody knows how to check is decoration. This is also the
    // artefact set a CRA / procurement dossier points at.
    expect(readme).toContain(`${CLI_BIN} verify-evidence ${SBOM}`);
    expect(readme).toMatch(/gh release download/);
  });

  it("states what the signature does NOT prove", () => {
    expect(readme).toMatch(/does not prove|do not prove|Neither asserts/i);
  });

  it("documents SLSA provenance, npm audit signatures and the offline Ed25519 path", () => {
    // The repo is public, so attestations and `npm publish --provenance` run (release.yml
    // gates them on visibility). The README must say how to check them, and keep the
    // offline signature as the path that needs no sigstore or npm.
    expect(readme).toMatch(/SLSA build provenance/);
    expect(readme).toContain("npm audit signatures");
    expect(readme).toMatch(/Ed25519 signature[^\n]*\n?[^\n]*offline path/);
    expect(readme).not.toMatch(/provenance is not available yet/i);
  });
});
