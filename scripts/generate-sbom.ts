/**
 * Generates a CycloneDX 1.7 SBOM (`infraweaver.cdx.json`) for Infraweaver's own
 * supply chain, from `pnpm-lock.yaml` — the machine-readable list of every
 * locked dependency + version + integrity hash, so a downstream scanner can
 * answer "does the newly-announced CVE in package X affect Infraweaver?" without
 * cloning and installing.
 *
 * Why hand-rolled: `npm sbom` cannot read a pnpm-installed tree (it reports
 * hundreds of ESBOMPROBLEMS against the symlinked layout), and pulling an
 * unpinned SBOM generator at release time would undercut the supply-chain
 * story the SBOM exists to tell. The lockfile is the source of truth pnpm
 * installs from — including it verbatim is the honest inventory. Note the
 * published action BUNDLES its dependencies (esbuild → dist/), so the locked
 * set is exactly the code that can end up in the artefact or the build.
 *
 * - generate: `pnpm run sbom` (or `node scripts/generate-sbom.ts`) → infraweaver.cdx.json
 * - validated offline in `test/sbom.test.ts` against the CycloneDX 1.7 schema
 *   fixture AND the 1.6 one (the same pair the VEX emitter validates against):
 *   the document stays inside the 1.6 structural subset so a consumer that has
 *   not moved to ECMA-424 2nd ed. can still read our supply chain.
 *
 * Deterministic: the serial number derives from the lockfile bytes and no
 * timestamp is embedded, so the same lockfile ⇒ byte-identical SBOM.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "yaml";
import { deterministicUuid } from "#app/mcp/terraform/oscal";
import packageJson from "#package.json" with { type: "json" };

const scriptDir = dirname(fileURLToPath(import.meta.url));

/** Kept in step with the VEX emitter's `CYCLONEDX_SPEC_VERSION` — one product,
 *  one CycloneDX version across every artefact it signs. */
export const CYCLONEDX_SBOM_SPEC_VERSION = "1.7" as const;

interface SbomComponent {
  type: "library";
  "bom-ref": string;
  name: string;
  version: string;
  purl: string;
  hashes?: { alg: "SHA-512" | "SHA-1"; content: string }[];
}

export interface CycloneDxSbom {
  bomFormat: "CycloneDX";
  specVersion: typeof CYCLONEDX_SBOM_SPEC_VERSION;
  serialNumber: string;
  version: number;
  metadata: {
    tools: {
      components: { type: "application"; name: string; version: string }[];
    };
    component: {
      type: "application";
      "bom-ref": string;
      name: string;
      version: string;
      purl: string;
    };
  };
  components: SbomComponent[];
}

/** split a pnpm lock `packages:` key (`name@version`, possibly `@scope/name@version`,
 * possibly with a `(peer)` suffix) into name + version; null for git/link deps
 * whose version isn't a bare semver-ish token. */
export function splitLockKey(
  key: string,
): { name: string; version: string } | null {
  const bare = key.replace(/\(.*$/, "").trim();
  const at = bare.lastIndexOf("@");
  if (at <= 0) return null; // no version, or a bare @scope
  const name = bare.slice(0, at);
  const version = bare.slice(at + 1);
  if (!name || !version || version.includes("/") || version.includes(":"))
    return null;
  return { name, version };
}

/** `sha512-<base64>` (SRI) → CycloneDX hash entry (hex content). */
export function integrityToHash(
  integrity: string | undefined,
): { alg: "SHA-512" | "SHA-1"; content: string } | null {
  if (!integrity) return null;
  const m = integrity.match(/^(sha512|sha1)-([A-Za-z0-9+/=]+)$/);
  if (!m) return null;
  return {
    alg: m[1] === "sha512" ? "SHA-512" : "SHA-1",
    content: Buffer.from(m[2]!, "base64").toString("hex"),
  };
}

function purlOf(name: string, version: string): string {
  // pkg:npm purls percent-encode the scope's @ (pkg:npm/%40scope/name@version).
  const encoded = name.startsWith("@") ? `%40${name.slice(1)}` : name;
  return `pkg:npm/${encoded}@${version}`;
}

export function buildSbomFromLockfile(
  lockText: string,
  appVersion: string,
): CycloneDxSbom {
  const lock = parse(lockText) as {
    packages?: Record<string, { resolution?: { integrity?: string } }>;
  };
  const components: SbomComponent[] = [];
  const seen = new Set<string>();
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    const split = splitLockKey(key);
    if (!split) continue;
    const ref = `${split.name}@${split.version}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    const hash = integrityToHash(entry.resolution?.integrity);
    components.push({
      type: "library",
      "bom-ref": purlOf(split.name, split.version),
      name: split.name,
      version: split.version,
      purl: purlOf(split.name, split.version),
      ...(hash ? { hashes: [hash] } : {}),
    });
  }
  components.sort((a, b) => a["bom-ref"].localeCompare(b["bom-ref"]));

  const lockDigest = createHash("sha256").update(lockText).digest("hex");
  return {
    bomFormat: "CycloneDX",
    specVersion: CYCLONEDX_SBOM_SPEC_VERSION,
    serialNumber: `urn:uuid:${deterministicUuid(`sbom|${lockDigest}|${appVersion}`)}`,
    version: 1,
    metadata: {
      tools: {
        components: [
          { type: "application", name: "infraweaver", version: appVersion },
        ],
      },
      component: {
        type: "application",
        "bom-ref": purlOf("infraweaver", appVersion),
        name: "infraweaver",
        version: appVersion,
        purl: purlOf("infraweaver", appVersion),
      },
    },
    components,
  };
}

export function renderSbom(): string {
  const lockText = readFileSync(
    join(scriptDir, "..", "pnpm-lock.yaml"),
    "utf8",
  );
  return `${JSON.stringify(buildSbomFromLockfile(lockText, packageJson.version), null, 2)}\n`;
}

// pathToFileURL (not a `file://${argv[1]}` template) so the check also works
// on Windows, where argv[1] is a backslashed path with a drive letter.
const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const outPath = join(scriptDir, "..", "infraweaver.cdx.json");
  writeFileSync(outPath, renderSbom());
  process.stdout.write(`wrote ${outPath}\n`);
}
