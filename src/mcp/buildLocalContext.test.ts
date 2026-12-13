import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { buildLocalContext } from "#app/mcp/buildLocalContext";
import { localScanPayload, type ScanContext } from "#app/mcp/terraform/scanContext";

const tmpdirs: string[] = [];
afterEach(() => {
  for (const d of tmpdirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("localScanPayload", () => {
  it("is the scan half of the local MCP server's payload", () => {
    const options = { cwd: "/repo", toolsEnabled: "tflint", toolsNetwork: "terraform=open" };
    const local = buildLocalContext(options);
    tmpdirs.push(local.tmpdir);
    // the stdio server's context still serves wherever a scan context is asked for
    const asScan: ScanContext = local;
    expect(asScan.payload).toMatchObject(localScanPayload(options));
  });
});
