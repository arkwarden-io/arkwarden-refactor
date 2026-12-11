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
 * and remains the whole control on runners that can't grant one.
 *
 * DEFAULT. `tools_network` is an allow-list unless the workflow says `open`: a
 * scanner reaches only its documented endpoints (an operator adds a private mirror
 * with `allow=<host>`), and the engine's own Terraform runs in the shell's sandbox
 * with the shell's network allow-list (see `tfSandbox.ts`). `deny` is the older
 * spelling of the same policy and is still read.
 */

/** `deny` is what `allowlist` is called inside: the documented hosts only, everything else refused. */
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
 *   - infracost: its pricing API, the one place the API key is sent. A self-hosted
 *     pricing endpoint is not read, so it is not admitted either.
 *
 * An operator whose runner uses a private mirror adds it via
 * `tools_network: "deny,allow=<host>"`.
 */
export const SCANNER_EGRESS_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  trivy: ["ghcr.io", "public.ecr.aws"],
  tflint: ["github.com", "api.github.com", "objects.githubusercontent.com"],
  checkov: [],
  infracost: ["pricing.api.infracost.io"],
};

/**
 * Parse the `tools_network` input (comma- or newline-separated). Grammar
 * mirrors `tools_enabled`:
 *
 *   - `allowlist` / `open` — base policy for every tool (default allowlist; `deny` is
 *     the same as `allowlist`);
 *   - `<tool>=allowlist|open` — per-tool override (`trivy=open`, `terraform=open`);
 *   - `allow=<host>`       — extra NO_PROXY host admitted for every denied tool
 *     (private DB mirrors).
 *
 * Unrecognised tokens are collected, never fatal — a typo must not silently
 * change a security posture NOR fail the run.
 */
export function parseToolsNetwork(raw: string | undefined): ToolsNetworkDirective {
  const directive: ToolsNetworkDirective = {
    base: "deny",
    perTool: new Map<string, EgressPolicy>(),
    unknown: [],
    extraAllowedHosts: [],
  };
  for (const token of (raw ?? "").split(/[\n,]/)) {
    const t = token.trim().toLowerCase();
    if (!t) continue;
    if (t === "deny" || t === "allowlist" || t === "open") {
      directive.base = t === "open" ? "open" : "deny";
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
      if (value === "deny" || value === "allowlist" || value === "open") {
        directive.perTool.set(key, value === "open" ? "open" : "deny");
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
  /** hosts this run needs on top of the tool's documented ones (checkov fetching modules) */
  extraHosts: readonly string[] = [],
): Record<string, string> | null {
  if (egressPolicyFor(tool, directive) !== "deny") return null;
  const allowed = [
    "127.0.0.1",
    "localhost",
    ...(SCANNER_EGRESS_ALLOWLIST[tool] ?? []),
    ...extraHosts,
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
