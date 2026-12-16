// The shell-network section of the run summary: what the sandbox's egress proxies refused and
// why the shell may not have started, worded for this product. The sandbox records both
// (`refusedEgress`, `shellNetworkUnavailable`); the section is the host's to write.

import type { RefusalReason, RefusedHost } from "@arkwarden/sandbox/egressProxy";
import { refusedEgress, shellNetworkUnavailable } from "@arkwarden/sandbox/network";
import { CONFIG_FILE } from "#app/brand";
import { WITHHELD_SHELL_NETWORK_HOSTS } from "#app/mcp/allowListDefaults";
import { tableCell } from "#app/utils/markdownTable";

const REASON_TEXT: Record<RefusalReason, string> = {
  "not-allowed": "not on the allow-list",
  "ip-literal": "an IP address",
  "bad-port": "not port 443",
  "bad-target": "not a plain hostname",
  "private-address": "resolves to a non-public address",
  "dns-failed": "did not resolve",
  "plain-http": "plain http",
};

/** the table the summary shows; exported so the shape is testable without a proxy. */
export function renderShellNetworkSummary(
  refused: readonly RefusedHost[],
  note: string | undefined,
): string | undefined {
  const lines: string[] = [];
  if (note) {
    lines.push("### Shell network", "", note);
  }
  if (refused.length > 0) {
    if (lines.length === 0) lines.push("### Shell network", "");
    else lines.push("");
    lines.push(
      "The agent's shell reaches only an allow-list of hosts, and these were refused:",
      "",
      "| Host | Requests | Why |",
      "| --- | ---: | --- |",
    );
    for (const entry of refused.slice(0, 25)) {
      lines.push(
        `| \`${tableCell(entry.host)}\` | ${entry.count} | ${tableCell(REASON_TEXT[entry.reason])} |`,
      );
    }
    if (refused.length > 25) lines.push(`| … | | ${refused.length - 25} more |`);
    lines.push(
      "",
      `To let the shell reach a host, add it to \`shell_network_allow\` in \`${CONFIG_FILE}\` on the base branch: a hostname or \`*.example.com\`, port 443 only. Ports, IP addresses and plain http are never allowed.`,
    );
    if (refused.some((entry) => WITHHELD_SHELL_NETWORK_HOSTS.includes(entry.host))) {
      lines.push(
        "",
        `\`${WITHHELD_SHELL_NETWORK_HOSTS.join("`, `")}\` are withheld because a \`git push\` or a package publish goes there: only the workflow can put one back, with the \`shell_network_restore\` action input, never a file in the checkout.`,
      );
    }
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/** the run summary's shell-network section, or undefined when there is nothing to say. */
export function shellNetworkSummary(): string | undefined {
  return renderShellNetworkSummary(refusedEgress(), shellNetworkUnavailable());
}
