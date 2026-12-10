// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SHELL_NETWORK_HOSTS,
  WITHHELD_SHELL_NETWORK_HOSTS,
} from "#app/mcp/shellNetworkPolicy";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/**
 * `tools_network` describes the shell's allow-list in prose. It said "the package registries"
 * after npm and yarn left the list, which told an operator a registry was reachable that is not.
 * github.com and pypi.org have left it too: they come back only with `shell_network_restore`.
 */
describe("the tools_network description of the shell allow-list", () => {
  const text = read("action.yml")
    .split("\n")
    .find((l) => l.startsWith('    description: "Network policy for the tools'));

  it("names every default host and none that is not one", () => {
    expect(text).toBeDefined();
    for (const host of DEFAULT_SHELL_NETWORK_HOSTS) expect(text).toContain(host);
    for (const host of WITHHELD_SHELL_NETWORK_HOSTS)
      expect(DEFAULT_SHELL_NETWORK_HOSTS).not.toContain(host);
    expect(text).toContain(
      "github.com, pypi.org, registry.npmjs.org, registry.yarnpkg.com and api.github.com are not on it",
    );
    expect(text).not.toContain("the package registries");
  });

  it("says github.com and pypi.org come back only with shell_network_restore, and stay an exfiltration path then", () => {
    expect(text).toMatch(
      /github\.com and pypi\.org come back only with the 'shell_network_restore' input/,
    );
    expect(text).toMatch(/residual exfiltration path/);
  });
});
