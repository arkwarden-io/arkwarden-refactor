/**
 * Supply-chain guard for the workflow templates we ship.
 *
 * `toolchainIntegrity.ts` refuses to EXECUTE a known-compromised scanner. That is
 * the backstop, not the fix: it only fires once a poisoned build is already on the
 * runner. The fix is upstream of it — every template that installs Trivy must pin
 * the TOOL version, not just SHA-pin the action.
 *
 * The distinction is the whole lesson of the March 2026 TeamPCP compromise. All 7
 * `setup-trivy` tags were repointed at infostealer commits, which a SHA pin defeats
 * outright. But a malicious **0.69.4** was also published to every official channel,
 * and `setup-trivy` defaults `version: latest` — so a correctly SHA-pinned action
 * would still have fetched the backdoored binary. Both pins are required; only one
 * of them was in place.
 *
 * These tests read the shipped templates as text (no YAML parser: the READMEs embed
 * their workflow inside a fenced block) and assert the two properties that matter —
 * every install site pins a version, and no pinned version is one the denylist knows
 * to be malicious.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compromisedRelease } from "#app/mcp/terraform/toolchainIntegrity";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/** every shipped file that could install Trivy: the READMEs (English + the
 *  translated summaries) and every example workflow, recursively. */
function templateFiles(): string[] {
  const out = [join(repoRoot, "README.md")];
  for (const lang of readdirSync(join(repoRoot, "docs", "i18n"))) {
    if (lang.startsWith("README.") && lang.endsWith(".md")) {
      out.push(join(repoRoot, "docs", "i18n", lang));
    }
  }
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.ya?ml$/.test(entry.name)) out.push(full);
    }
  };
  walk(join(repoRoot, "examples"));
  return out;
}

interface TrivyInstall {
  file: string;
  /** the pinned tool version (`v0.72.0`), or null when the step pins nothing —
   *  which means `setup-trivy`'s `version: latest` default applies. */
  version: string | null;
}

/**
 * Every `aquasecurity/setup-trivy` step in `text`, with the `version:` it pins.
 *
 * Line-based on purpose: the same shape has to be read out of a YAML file AND out
 * of a markdown code fence. `with:` is a SIBLING key of `uses:`, so it sits at the
 * same column — the step ends at the first line indented LESS than that, which is
 * exactly where the next `- ` list item begins. Scanning stops there so a
 * `version:` belonging to a LATER step can never be mis-attributed to this one
 * (which would turn an unpinned install into a false pass).
 */
function trivyInstalls(file: string, text: string): TrivyInstall[] {
  const lines = text.split(/\r?\n/);
  const out: TrivyInstall[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!line.includes("aquasecurity/setup-trivy@")) continue;
    const col = line.indexOf("uses:");
    let version: string | null = null;
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j] ?? "";
      if (!next.trim()) continue;
      const indent = next.length - next.trimStart().length;
      if (indent < col) break; // dedented out of this step (the next `- ` item)
      const m = /version:\s*(v?[\d.]+)/.exec(next);
      if (m?.[1]) {
        version = m[1];
        break;
      }
    }
    out.push({ file: file.slice(repoRoot.length).replace(/\\/g, "/"), version });
  }
  return out;
}

const INSTALLS = templateFiles().flatMap((f) => trivyInstalls(f, readFileSync(f, "utf8")));

describe("shipped templates: Trivy tool pinning", () => {
  it("finds the setup-trivy steps (guards the parser itself)", () => {
    // A silent zero would make every assertion below vacuously true — the exact
    // way a supply-chain test rots into decoration.
    expect(INSTALLS.length).toBeGreaterThan(20);
  });

  it("pins a tool version at every install site — a SHA-pinned action still defaults to latest", () => {
    const unpinned = INSTALLS.filter((i) => i.version === null).map((i) => i.file);
    expect(unpinned).toEqual([]);
  });

  it("pins the SAME version everywhere, so one bump can't half-land", () => {
    expect([...new Set(INSTALLS.map((i) => i.version))]).toHaveLength(1);
  });

  it("never pins a release the compromised-scanner denylist would refuse to run", () => {
    const poisoned = INSTALLS.filter(
      // the denylist is keyed on the bare semver `trivy --version` reports.
      (i) => compromisedRelease("trivy", (i.version ?? "").replace(/^v/, "")) !== null,
    );
    expect(poisoned).toEqual([]);
  });
});

/** every `pipx install checkov` / `pip install --user checkov` in the shipped templates. */
function checkovInstalls(): { file: string; spec: string }[] {
  const out: { file: string; spec: string }[] = [];
  for (const file of templateFiles()) {
    for (const m of readFileSync(file, "utf8").matchAll(
      /(?:pipx install|pip3? install(?: --user)?) (checkov[^\s;]*)/g,
    )) {
      out.push({ file: file.slice(repoRoot.length).replace(/\\/g, "/"), spec: m[1] ?? "" });
    }
  }
  return out;
}

describe("shipped templates: Checkov tool pinning", () => {
  const installs = checkovInstalls();

  it("finds the checkov install steps (guards the parser itself)", () => {
    expect(installs.length).toBeGreaterThan(20);
  });

  it("pins an exact version at every install site — an unpinned install drifts per customer run", () => {
    const unpinned = installs.filter((i) => !/^checkov==\d+\.\d+\.\d+$/.test(i.spec));
    expect(unpinned).toEqual([]);
  });

  it("pins the version the image and the generated severity table are built from", () => {
    const dockerfile = readFileSync(join(repoRoot, "Dockerfile"), "utf8");
    const image = /ARG CHECKOV_VERSION=(\S+)/.exec(dockerfile)?.[1];
    expect(image).toBeDefined();
    expect([...new Set(installs.map((i) => i.spec))]).toEqual([`checkov==${image}`]);
  });
});

/**
 * checkov pins asteval==1.0.6 exactly, below the sandbox-escape fixes in asteval 1.0.9, so
 * installing checkov alone gives a customer's runner the vulnerable asteval. The image installs
 * the hashed docker/checkov-requirements.txt (which overrides the pin); a template that installs
 * checkov with pipx or pip must raise asteval to that file's pin right after.
 */
describe("shipped templates: asteval raised past checkov's pin", () => {
  const requirements = readFileSync(join(repoRoot, "docker", "checkov-requirements.txt"), "utf8");
  const asteval = /^asteval==(\S+)/m.exec(requirements)?.[1] ?? "";

  /** the file's text with `${NAME}` replaced by its `NAME: "value"` variable (GitLab, Azure). */
  function expand(text: string): string {
    return text.replace(/\$\{([A-Z_]+)\}/g, (whole, name: string) => {
      const value = new RegExp(`^\\s*${name}:\\s*"([^"]+)"`, "m").exec(text)?.[1];
      return value ?? whole;
    });
  }

  interface Site {
    file: string;
    line: number;
    /** the asteval install found on the install's line or the three after it, or null */
    raise: string | null;
  }

  function sites(): Site[] {
    const out: Site[] = [];
    for (const file of templateFiles()) {
      const lines = expand(readFileSync(file, "utf8")).split(/\r?\n/);
      lines.forEach((line, i) => {
        const install = /\b(?:pipx install|pip3? install)\b[^\n]*?\bcheckov==/.exec(line);
        if (!install) return;
        // the rest of this line after the checkov install, then the next three lines
        const window = [
          line.slice(install.index + install[0].length),
          ...lines.slice(i + 1, i + 4),
        ];
        const raise =
          window
            .map(
              (l) =>
                /pipx runpip checkov install(?: --quiet)? (asteval==\S+)/.exec(l)?.[1] ??
                /pip3? install(?: --user| --quiet)* "?(asteval==[^\s"]+)/.exec(l)?.[1],
            )
            .find(Boolean) ?? null;
        out.push({ file: file.slice(repoRoot.length).replace(/\\/g, "/"), line: i + 1, raise });
      });
    }
    return out;
  }

  const found = sites();

  it("reads the asteval pin and finds the install sites (guards the parser)", () => {
    expect(asteval).toMatch(/^\d+\.\d+\.\d+$/);
    expect(found.length).toBeGreaterThan(30);
  });

  it("raises asteval to the image's pin after every checkov install", () => {
    const missing = found
      .filter((s) => s.raise !== `asteval==${asteval}`)
      .map((s) => `${s.file}:${s.line} ${s.raise ?? "(none)"}`);
    expect(missing).toEqual([]);
  });

  it("names the asteval pin in every checkov cache key, so a cached venv cannot skip the raise", () => {
    const stale: string[] = [];
    for (const file of templateFiles()) {
      for (const m of readFileSync(file, "utf8").matchAll(/key: (checkov-\S+)/g)) {
        if (!m[1]?.includes(`-asteval-${asteval}-`)) {
          stale.push(`${file.slice(repoRoot.length)}: ${m[1]}`);
        }
      }
    }
    expect(stale).toEqual([]);
  });
});
