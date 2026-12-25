/**
 * The scanner versions are written out by hand in the Dockerfile, in the CI
 * workflows that build the same toolchain, and in the templates customers copy.
 * No updater reads ARG-shaped pins, so nothing keeps them equal except this
 * test: a bump that lands in one place and not the others fails here instead
 * of leaving the image, CI and the shipped templates on different tools.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string): string => readFileSync(join(repoRoot, rel), "utf8");

const dockerfile = read("Dockerfile");

function dockerArg(name: string): string {
  const value = new RegExp(`^ARG ${name}=(\\S+)`, "m").exec(dockerfile)?.[1];
  if (!value) throw new Error(`Dockerfile has no ARG ${name}`);
  return value;
}

const TF = dockerArg("TF_VERSION");
const TFLINT = dockerArg("TFLINT_VERSION");
const TRIVY = dockerArg("TRIVY_VERSION");
const CHECKOV = dockerArg("CHECKOV_VERSION");

describe("Dockerfile scanner pins match every other place they are written", () => {
  it("reads versions in the shape this test expects (guards the parser)", () => {
    expect(TF).toMatch(/^\d+\.\d+\.\d+$/);
    expect(TFLINT).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(TRIVY).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(CHECKOV).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("eval-scan.yml installs the same terraform, tflint, trivy and checkov", () => {
    const text = read(".github/workflows/eval-scan.yml");
    expect(/TF_VERSION: "([^"]+)"/.exec(text)?.[1]).toBe(TF);
    expect(/tflint_version: (\S+)/.exec(text)?.[1]).toBe(TFLINT);
    expect(/^\s+version: (v[\d.]+)/m.exec(text)?.[1]).toBe(TRIVY);
    expect(/expected checkov ([\d.]+)/.exec(text)?.[1]).toBe(CHECKOV);
  });

  // pipx would resolve checkov's own exact asteval==1.0.6 pin; the image's hashed file overrides it.
  it("eval-scan.yml installs checkov from the image's hashed requirements, not by resolving", () => {
    const text = read(".github/workflows/eval-scan.yml");
    expect(text).not.toMatch(/pipx install[^\n]*checkov/);
    expect(text).toMatch(
      /uv pip install [^\n]*--no-deps[^\n]*--require-hashes[^\n]*-r docker\/checkov-requirements\.txt/,
    );
    expect(/uv venv [^\n]*--python (3\.\d+)/.exec(text)?.[1]).toBe("3.13");
  });

  it("plan-oracle.yml installs the same terraform", () => {
    const text = read(".github/workflows/plan-oracle.yml");
    expect(/TF_VERSION: "([^"]+)"/.exec(text)?.[1]).toBe(TF);
  });

  it("supply-chain.yml scans with the same trivy", () => {
    const text = read(".github/workflows/supply-chain.yml");
    expect(/TRIVY_VERSION: (\S+)/.exec(text)?.[1]).toBe(TRIVY);
  });

  it("the README template pins the same trivy and checkov", () => {
    const text = read("README.md");
    expect(/^\s+version: (v[\d.]+)/m.exec(text)?.[1]).toBe(TRIVY);
    expect(/checkov==([\d.]+)/.exec(text)?.[1]).toBe(CHECKOV);
  });
});

describe("checkov's dependency tree is pinned by hash", () => {
  const requirements = read("docker/checkov-requirements.txt");
  // one entry per requirement: a "name==version" line and its continuation lines
  const entries = requirements
    .split(/\n(?=\S)/)
    .map((e) => e.trim())
    .filter((e) => e && !e.startsWith("#"));

  it("pins the same checkov the Dockerfile asserts", () => {
    expect(/^checkov==([\d.]+)/m.exec(requirements)?.[1]).toBe(CHECKOV);
  });

  it("pins every requirement exactly and with at least one sha256", () => {
    expect(entries.length).toBeGreaterThan(1);
    for (const entry of entries) {
      expect(entry, entry.split("\n")[0]).toMatch(/^[A-Za-z0-9._-]+==[^\s;]+/);
      expect(entry, entry.split("\n")[0]).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    }
  });

  it("is installed with --require-hashes from that file", () => {
    expect(dockerfile).toContain(
      "COPY docker/checkov-requirements.txt /tmp/checkov-requirements.txt",
    );
    expect(dockerfile).toMatch(
      /uv pip install [^\n]*--require-hashes[^\n]*-r \/tmp\/checkov-requirements\.txt/,
    );
  });

  // checkov pins asteval==1.0.6 exactly, below the sandbox-escape fixes in 1.0.9, so the file is
  // compiled with an override and installed as the complete set it is, without re-resolving.
  it("pins asteval at 1.0.9 or later", () => {
    const version = /^asteval==(\d+)\.(\d+)\.(\d+)/m.exec(requirements);
    expect(version, "asteval pin").not.toBeNull();
    const [major = 0, minor = 0, patch = 0] = (version ?? []).slice(1).map(Number);
    expect(major * 1e6 + minor * 1e3 + patch).toBeGreaterThanOrEqual(1_000_009);
  });

  it("is installed with --no-deps, since the override conflicts with checkov's own pin", () => {
    expect(dockerfile).toMatch(
      /uv pip install [^\n]*--no-deps[^\n]*-r \/tmp\/checkov-requirements\.txt/,
    );
  });
});

describe("the image installs nothing by piping a remote script into a shell", () => {
  // The Dockerfile runs as root at build time and the resulting image mounts the developer's
  // ~/.ssh under --privileged, so every download is a pinned release asset with a pinned or
  // published sha256, never `curl | sh`.
  const executable = dockerfile
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("#"))
    .join("\n");

  it("has no `curl ... | sh` or `| bash` anywhere", () => {
    expect(executable).not.toMatch(/\|\s*(?:sudo\s+)?(?:ba|da|z)?sh\b/);
  });

  it("pins a 64-hex sha256 for each architecture of node, gh, terraform, tflint and trivy", () => {
    for (const tool of ["NODE", "GH", "TF", "TFLINT", "TRIVY"]) {
      for (const arch of ["AMD64", "ARM64"]) {
        expect(dockerArg(`${tool}_SHA256_${arch}`), `${tool}_SHA256_${arch}`).toMatch(
          /^[0-9a-f]{64}$/,
        );
      }
    }
    expect(executable).toContain("sha256sum -c -");
  });

  it("takes no checksum from the host that serves the zip (no SHA256SUMS / checksums.txt fetch)", () => {
    expect(executable).not.toMatch(/SHA256SUMS|checksums\.txt|\.sums/);
  });

  it("installs the node major the package requires", () => {
    const engines = (JSON.parse(read("package.json")) as { engines: { node: string } }).engines
      .node;
    expect(dockerArg("NODE_VERSION").split(".")[0]).toBe(/\d+/.exec(engines)?.[0]);
  });
});

describe("setup-terraform and setup-tflint in the shipped templates", () => {
  // a SHA-pinned action still installs floating-latest unless the tool version is pinned too
  const templates = [
    "README.md",
    ...readdirSync(join(repoRoot, "docs", "i18n"))
      .filter((name) => name.startsWith("README."))
      .map((name) => `docs/i18n/${name}`),
    ...["examples", "examples/workflows"].flatMap((dir) =>
      readdirSync(join(repoRoot, dir))
        .filter((name) => name.endsWith(".yml"))
        .map((name) => `${dir}/${name}`),
    ),
  ];

  /** The `with:` lines of each step that uses `action`, as one string per step. */
  function stepInputs(text: string, action: string): string[] {
    const lines = text.split("\n");
    const inputs: string[] = [];
    lines.forEach((line, i) => {
      if (!line.includes(`uses: ${action}@`)) return;
      const indent = /^\s*/.exec(line)?.[0].length ?? 0;
      const step = [];
      for (const next of lines.slice(i + 1)) {
        if (next.trim() !== "" && (/^\s*/.exec(next)?.[0].length ?? 0) < indent) break;
        if (/^\s*- /.test(next) && (/^\s*/.exec(next)?.[0].length ?? 0) <= indent) break;
        step.push(next);
      }
      inputs.push(step.join("\n"));
    });
    return inputs;
  }

  it("pin the tool version to the Dockerfile's, not just the action SHA", () => {
    let seen = 0;
    for (const file of templates) {
      const text = read(file);
      for (const step of stepInputs(text, "hashicorp/setup-terraform")) {
        seen++;
        expect(/terraform_version: (\S+)/.exec(step)?.[1], file).toBe(TF);
      }
      for (const step of stepInputs(text, "terraform-linters/setup-tflint")) {
        seen++;
        expect(/tflint_version: (\S+)/.exec(step)?.[1], file).toBe(TFLINT);
      }
    }
    expect(seen).toBeGreaterThan(20);
  });
});

describe("the terraform download in the GitLab and Azure DevOps templates", () => {
  // no setup action there: the template downloads the zip itself and checks its sha256
  it.each([
    "examples/gitlab-ci/findings-gate.gitlab-ci.yml",
    "examples/azure-pipelines/findings-gate.yml",
  ])("%s pins the Dockerfile's terraform and its amd64 sha256", (file) => {
    const text = read(file);
    const all = (name: string) =>
      [...text.matchAll(new RegExp(`^\\s+${name}: "([^"]+)"`, "gm"))].map((m) => m[1]);
    expect(new Set(all("TERRAFORM_VERSION"))).toEqual(new Set([TF]));
    expect(new Set(all("TERRAFORM_SHA256"))).toEqual(new Set([dockerArg("TF_SHA256_AMD64")]));
  });
});

describe("the diagram renderer pin", () => {
  // one source of truth: the action fetches from it, and the pin is written nowhere else
  const pinPath = "src/mcp/terraform/diagramRenderer.json";
  const pin = JSON.parse(read(pinPath)) as { url: string; sha256: string };

  it("names a release asset and a full sha256", () => {
    expect(pin.url).toMatch(
      /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/[^/]+\/[^/]+\.mjs$/,
    );
    expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is written nowhere else: not in the Dockerfile, the example workflow or the docs", () => {
    for (const file of [
      "Dockerfile",
      "examples/terraform-code-review.yml",
      "docs/terraform-code-review.md",
      "action.yml",
    ]) {
      const text = read(file);
      expect(text, file).not.toContain(pin.sha256);
      expect(text, file).not.toContain(pin.url);
    }
  });
});
