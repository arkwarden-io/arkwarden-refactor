import { PRODUCT_NAME } from "#app/brand";
import { run } from "#app/mcp/terraform/subprocess";

/**
 * Compromised-scanner gate (supply-chain phase 0.1).
 *
 * THE THREAT, CONCRETELY. In March 2026 the Trivy project was compromised
 * (TeamPCP): a malicious **v0.69.4** was published across GHCR, ECR Public,
 * Docker Hub, deb/rpm and `get.trivy.dev` on 19 Mar; 76 of 77 `trivy-action`
 * tags and all 7 `setup-trivy` tags were repointed at infostealer commits;
 * malicious 0.69.5 / 0.69.6 images followed on 22 Mar. The payload dumped
 * runner memory and called home. Advisory: GHSA-69fq-xp46-6x23. Last clean
 * release before the incident: 0.69.3.
 *
 * WHY THIS LIVES HERE. Infraweaver does not download the toolchain — it executes
 * whatever `trivy`/`checkov`/`tflint` the customer's CI put on PATH, inside the
 * customer's runner, alongside their credentials. So the registry-side controls
 * that failed in this incident are not ours to fix; what we CAN do is refuse to
 * execute a build we know is malicious. A scanner is the one subprocess whose
 * output we trust, so running a known-backdoored one is the worst case for an
 * attestation product: we would be both the execution vector and the notary.
 *
 * FAIL-CLOSED, NOT SKIP. Every other scanner problem here degrades to
 * "skipped" (absent binary, unparseable output) because a missing tool must not
 * block a run. A KNOWN-COMPROMISED tool is the opposite: continuing would mean
 * knowingly executing malware, so this throws and the run stops.
 */

/** A published release known to be malicious. */
interface CompromisedRelease {
  /** Binary name as invoked (matches the `run()` command). */
  tool: string;
  /** Exact affected versions — never a range, so a fix release can't be caught. */
  versions: readonly string[];
  /** Advisory id to name in the failure message. */
  advisory: string;
  /** Shortest safe instruction for the operator. */
  guidance: string;
}

/**
 * The denylist. Deliberately EXACT versions: a range would sweep up the fixed
 * release and turn a security control into an outage. Add an entry per advisory.
 */
export const COMPROMISED_RELEASES: readonly CompromisedRelease[] = [
  {
    tool: "trivy",
    versions: ["0.69.4", "0.69.5", "0.69.6"],
    advisory: "GHSA-69fq-xp46-6x23",
    guidance:
      "These builds contain an infostealer that dumps runner memory and exfiltrates it. " +
      "Pin trivy to 0.69.3 (the last clean release before the incident) or a fixed release " +
      "above 0.69.6, and re-pull from a trusted source — the compromised artifacts were " +
      "published to every official channel including GHCR, Docker Hub, deb/rpm and the " +
      "install script. Do NOT use aquasecurity/trivy-action or setup-trivy tags from the " +
      "incident window: they were repointed at the malicious commits.",
  },
];

/**
 * Extract a semantic version from a tool's `--version` output. Tools disagree
 * wildly on format (`Version: 0.55.0`, `TFLint version 0.52.0`, a bare
 * `3.2.0`), so take the first `x.y.z` that appears. Returns null when the output
 * carries no recognisable version. Pure.
 */
export function parseToolVersion(output: string): string | null {
  const m = /(\d+\.\d+\.\d+)/.exec(output);
  return m?.[1] ?? null;
}

/**
 * The advisory matching a tool+version, or null when the pair is not known to be
 * compromised. Pure — the whole decision is table-driven and testable without a
 * subprocess.
 */
export function compromisedRelease(
  tool: string,
  version: string | null,
): CompromisedRelease | null {
  if (!version) return null;
  return (
    COMPROMISED_RELEASES.find(
      (r) => r.tool === tool && r.versions.includes(version),
    ) ?? null
  );
}

/** The operator-facing failure text for a compromised tool. Pure. */
export function compromisedToolMessage(
  rel: CompromisedRelease,
  version: string,
): string {
  return (
    `refusing to run ${rel.tool} ${version}: this release is known-compromised (${rel.advisory}). ` +
    `${rel.guidance} ` +
    `${PRODUCT_NAME} fails closed here rather than execute a scanner it knows is backdoored — ` +
    "the scan did not run and no findings were produced."
  );
}

/** Cache: one `--version` probe per tool per process, not per scanned root. */
const probed = new Map<string, string | null>();

/** Reset the probe cache — tests only. */
export function resetToolVersionCache(): void {
  probed.clear();
}

/**
 * Every tool version probed this process, sorted by tool name — the scanner
 * half of the evidence bundle's PROVENANCE block (A.3). These are the versions
 * the integrity gate actually observed before executing each scanner, so the
 * signed bundle records the toolchain that genuinely ran — nothing is probed
 * retroactively and nothing is fabricated for a tool that never ran. `null`
 * means the tool ran a probe but printed no recognisable version.
 */
export function probedToolVersions(): {
  tool: string;
  version: string | null;
}[] {
  return [...probed.entries()]
    .map(([tool, version]) => ({ tool, version }))
    .sort((a, b) => a.tool.localeCompare(b.tool));
}

/**
 * Detect a tool's version by running `<tool> --version`. Returns null when the
 * binary is absent or prints nothing recognisable (both are non-events — the
 * caller's normal "skipped" path handles an absent tool).
 */
export function detectToolVersion(tool: string, cwd: string): string | null {
  const cached = probed.get(tool);
  if (cached !== undefined) return cached;
  const r = run(tool, ["--version"], cwd);
  const version = r.missing
    ? null
    : parseToolVersion(`${r.stdout}\n${r.stderr}`);
  probed.set(tool, version);
  return version;
}

/**
 * Fail-closed gate: throws when `tool` on PATH is a known-compromised release.
 * A no-op for an absent tool, an unknown version, or any tool with no advisory —
 * this must never become a reason a clean run fails.
 */
export function assertToolchainIntegrity(tool: string, cwd: string): void {
  const version = detectToolVersion(tool, cwd);
  const rel = compromisedRelease(tool, version);
  if (rel && version) throw new Error(compromisedToolMessage(rel, version));
}
