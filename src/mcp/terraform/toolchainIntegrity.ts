import {
  type CompromisedRelease,
  createToolchainIntegrity,
  compromisedRelease as sharedCompromisedRelease,
  compromisedToolMessage as sharedCompromisedToolMessage,
} from "@infraweaver-io/attest/toolchainIntegrity";
import { PRODUCT_NAME } from "#app/brand";
import { run } from "#app/mcp/terraform/subprocess";

/**
 * Compromised-scanner gate.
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
 * execute a build we know is malicious.
 *
 * FAIL-CLOSED, NOT SKIP. Every other scanner problem here degrades to
 * "skipped" (absent binary, unparseable output) because a missing tool must not
 * block a run. A KNOWN-COMPROMISED tool is the opposite: continuing would mean
 * knowingly executing malware, so this throws and the run stops.
 */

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

/** How the current `assertToolchainIntegrity` call wants its probe spawned. */
type ProbeSpawn = (args: string[]) => {
  cmd: string;
  args: string[];
  env: Record<string, string> | undefined;
};
let probeSpawn: ProbeSpawn | undefined;

/**
 * `probe` is a late-bound wrapper rather than a direct `run` reference so
 * `vi.mock("#app/mcp/terraform/subprocess")` still intercepts it regardless of
 * module evaluation order.
 */
const integrity = createToolchainIntegrity({
  probe: (tool, args, cwd) => {
    const spawn = probeSpawn?.(args) ?? { cmd: tool, args, env: undefined };
    return run(spawn.cmd, spawn.args, cwd, spawn.env);
  },
  table: COMPROMISED_RELEASES,
  productName: PRODUCT_NAME,
});

export type { CompromisedRelease } from "@infraweaver-io/attest/toolchainIntegrity";
export { parseToolVersion } from "@infraweaver-io/attest/toolchainIntegrity";

/**
 * The advisory matching a tool+version, or null when the pair is not known to be
 * compromised. Pure — the whole decision is table-driven and testable without a
 * subprocess.
 */
export function compromisedRelease(
  tool: string,
  version: string | null,
): CompromisedRelease | null {
  return sharedCompromisedRelease(tool, version, COMPROMISED_RELEASES);
}

/** The operator-facing failure text for a compromised tool. Pure. */
export function compromisedToolMessage(rel: CompromisedRelease, version: string): string {
  return sharedCompromisedToolMessage(rel, version, PRODUCT_NAME);
}

/** Reset the probe cache — tests only. */
export function resetToolVersionCache(): void {
  integrity.resetToolVersionCache();
}

/**
 * Every tool version probed this process, sorted by tool name — the scanner
 * half of the evidence bundle's PROVENANCE block. These are the versions
 * the integrity gate actually observed before executing each scanner, so the
 * signed bundle records the toolchain that genuinely ran.
 */
export function probedToolVersions(): { tool: string; version: string | null }[] {
  return integrity.probedToolVersions();
}

/**
 * Fail-closed gate: throws when `tool` on PATH is a known-compromised release.
 * A no-op for an absent tool, an unknown version, or any tool with no advisory.
 *
 * `spawn` runs the `--version` probe under the tool's egress policy: the probe
 * executes the very binary the policy is about, so it must not be the one
 * execution left outside it. The probe is synchronous, so the hand-off through
 * module state cannot interleave with another call.
 */
export function assertToolchainIntegrity(tool: string, cwd: string, spawn?: ProbeSpawn): void {
  probeSpawn = spawn;
  try {
    integrity.assertToolchainIntegrity(tool, cwd);
  } finally {
    probeSpawn = undefined;
  }
}
