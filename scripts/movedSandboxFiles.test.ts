// SPDX-License-Identifier: AGPL-3.0-or-later
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { movedSandboxFiles } from "./movedSandboxFiles.ts";

describe("movedSandboxFiles", () => {
  it("names every file the sandbox runner moved to the package, tests included", () => {
    const moved = [
      "src/mcp/shell.ts",
      "src/mcp/shell.test.ts",
      "src/mcp/shell.network.test.ts",
      "src/mcp/sandboxSeal.ts",
      "src/mcp/sandboxSeal.namespace.test.ts",
      "src/mcp/shellNetwork.ts",
      "src/mcp/shellNetworkPolicy.ts",
      "src/mcp/shellNetwork.test.ts",
      "src/mcp/shellEgressProxy.ts",
      "src/mcp/shellEnv.ts",
      "src/mcp/shellEnv.test.ts",
      "src/mcp/shellHome.ts",
      "src/mcp/workspaceCredentials.ts",
      "src/mcp/workspaceCredentials.test.ts",
      // another directory, and a Windows separator
      "src/utils/shell.ts",
      "src\\mcp\\shellHome.ts",
    ];
    expect(movedSandboxFiles(moved)).toEqual(moved);
  });

  it("leaves what this Action adds to the sandbox, and the agent's tools over it, alone", () => {
    const kept = [
      "src/mcp/sandboxHost.ts",
      "src/mcp/sandboxHost.test.ts",
      "src/mcp/harnessSeal.ts",
      "src/mcp/allowListDefaults.ts",
      "src/mcp/networkSummary.ts",
      "src/mcp/shellTool.ts",
      "src/mcp/shellTool.test.ts",
      "src/mcp/shellEnvContract.test.ts",
      "src/mcp/policySandbox.test.ts",
      "src/mcp/terraform/tfSandbox.ts",
      "src/scan/shell.json",
      "src/mcp/ashell.ts",
    ];
    expect(movedSandboxFiles(kept)).toEqual([]);
  });

  it("finds none under src/ today", () => {
    const files = readdirSync(join(import.meta.dirname, "..", "src"), {
      recursive: true,
      encoding: "utf8",
    });
    expect(movedSandboxFiles(files)).toEqual([]);
  });
});
