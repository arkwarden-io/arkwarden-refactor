/**
 * Per-scanner network egress control (supply-chain phase 0.2).
 *
 * THE THREAT. The TeamPCP trivy payload dumped runner memory and *called home* —
 * the breach was the exfiltration, not the dump. The 0.1 integrity gate refuses
 * builds we KNOW are compromised; this bounds the ones we don't: a scanner that
 * cannot egress is a local nuisance, not a breach.
 *
 * THE MECHANISM. Env-level proxy denial: the scanner subprocess gets
 * `HTTP(S)_PROXY` pointed at a blackhole (a local port nothing listens on, so
 * every proxied connection fails fast) and `NO_PROXY` naming only the hosts that
 * tool legitimately needs (trivy's DB registries, tflint's ruleset releases —
 * which bypass the proxy and connect directly). Go and Python HTTP stacks both
 * honour these variables, which covers all three scanners.
 *
 * HONESTY. On its own this is the *degrade path* of egress isolation — an env
 * contract, not a kernel boundary: a malicious binary can ignore proxy vars. So
 * an outcome produced under this control alone records
 * `egress_isolation: "partial"`, never a stronger claim. The kernel boundary is
 * `scannerNetns.ts`: a denied invocation that needs no network also runs in a
 * fresh network namespace where the runner allows one, and only then does the
 * outcome say `"kernel"`. This overlay is still applied inside the namespace,
 * and remains the whole control on runners that can't grant one. Deny is
 * OPT-IN (`tools_network` input): turning it on by default would break DB
 * pulls on runners whose mirrors we can't know about.
 */

export type EgressPolicy = "open" | "deny";

/** the parsed `tools_network` input: a base policy + per-tool overrides. */
export interface ToolsNetworkDirective {
  base: EgressPolicy;
  perTool: Map<string, EgressPolicy>;
  /** unrecognised tokens (warn, never fatal — matching `tools_enabled`). */
  unknown: string[];
  /** extra NO_PROXY hosts admitted for every denied tool (private mirrors). */
  extraAllowedHosts: string[];
}

/**
 * Hosts each scanner legitimately needs when its egress is denied. Deliberately
 * MINIMAL — every entry is a documented, first-party distribution endpoint, not
 * a convenience:
 *
 *   - trivy: vulnerability-DB / checks-bundle OCI registries (`trivy-db`,
 *     `trivy-checks` live on GHCR with the ECR Public mirror as fallback).
 *   - tflint: ruleset plugins are GitHub release assets, fetched by
 *     `tflint --init`.
 *   - checkov: scans fully offline — needs nothing.
 *
 * An operator whose runner uses a private mirror adds it via
 * `tools_network: "deny,allow=<host>"`.
 */
export const SCANNER_EGRESS_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  trivy: ["ghcr.io", "public.ecr.aws"],
  tflint: ["github.com", "api.github.com", "objects.githubusercontent.com"],
  checkov: [],
};

/**
 * Parse the `tools_network` input (comma- or newline-separated). Grammar
 * mirrors `tools_enabled`:
 *
 *   - `deny` / `open`      — base policy for every scanner (default open);
 *   - `<tool>=deny|open`   — per-tool override (`trivy=deny`);
 *   - `allow=<host>`       — extra NO_PROXY host admitted for every denied tool
 *     (private DB mirrors).
 *
 * Unrecognised tokens are collected, never fatal — a typo must not silently
 * change a security posture NOR fail the run.
 */
export function parseToolsNetwork(raw: string | undefined): ToolsNetworkDirective {
  const directive: ToolsNetworkDirective = {
    base: "open",
    perTool: new Map<string, EgressPolicy>(),
    unknown: [],
    extraAllowedHosts: [],
  };
  for (const token of (raw ?? "").split(/[\n,]/)) {
    const t = token.trim().toLowerCase();
    if (!t) continue;
    if (t === "deny" || t === "open") {
      directive.base = t;
      continue;
    }
    const eq = t.indexOf("=");
    if (eq > 0) {
      const key = t.slice(0, eq).trim();
      const value = t.slice(eq + 1).trim();
      if (key === "allow" && value) {
        directive.extraAllowedHosts.push(value);
        continue;
      }
      if (value === "deny" || value === "open") {
        directive.perTool.set(key, value);
        continue;
      }
    }
    directive.unknown.push(token.trim());
  }
  return directive;
}

/** The effective policy for one tool under a directive. */
export function egressPolicyFor(
  tool: string,
  directive: ToolsNetworkDirective | undefined,
): EgressPolicy {
  if (!directive) return "open";
  return directive.perTool.get(tool) ?? directive.base;
}

// A local port with nothing listening: every proxied connection is refused
// immediately (fail-fast), rather than hanging on an unroutable address.
const BLACKHOLE_PROXY = "http://127.0.0.1:9";

/**
 * The env overlay that denies a tool's egress, or null when its policy is open.
 * Both case spellings are set — Go reads either, Python's requests prefers
 * lowercase. `NO_PROXY` admits the tool's documented endpoints (plus loopback,
 * which is never egress) so the tool keeps working while everything else dies
 * at the blackhole.
 */
export function egressEnvFor(
  tool: string,
  directive: ToolsNetworkDirective | undefined,
): Record<string, string> | null {
  if (egressPolicyFor(tool, directive) !== "deny") return null;
  const allowed = [
    "127.0.0.1",
    "localhost",
    ...(SCANNER_EGRESS_ALLOWLIST[tool] ?? []),
    ...(directive?.extraAllowedHosts ?? []),
  ].join(",");
  return {
    HTTP_PROXY: BLACKHOLE_PROXY,
    HTTPS_PROXY: BLACKHOLE_PROXY,
    http_proxy: BLACKHOLE_PROXY,
    https_proxy: BLACKHOLE_PROXY,
    NO_PROXY: allowed,
    no_proxy: allowed,
  };
}
