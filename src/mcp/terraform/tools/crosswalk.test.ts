import { describe, expect, it } from "vitest";
import type { ToolContext } from "#app/mcp/server";
import { ComplianceCrosswalkTool } from "#app/mcp/terraform/tools/crosswalk";

describe("ComplianceCrosswalkTool", () => {
  it("wraps the report in the ok envelope with the indicative-crosswalk note", async () => {
    const tool = ComplianceCrosswalkTool({} as unknown as ToolContext);
    const exec = tool.execute as (
      p: unknown,
      c: unknown,
    ) => Promise<{ content: [{ type: "text"; text: string }]; isError?: boolean }>;
    const result = await exec(
      {
        concerns: [
          { id: "a", rule_id: "trivy:AVD-AWS-0088", evidence: "bucket lacks encryption" },
          { id: "z", rule_id: "none", evidence: "completely unrelated text" },
        ],
      },
      {},
    );

    const text = result.content[0].text;
    expect(result.isError).toBeUndefined();
    expect(text).toContain("ok: true");
    expect(text).toContain("concern_id: a");
    expect(text).toContain("unmapped_concern_ids[1]: z");
    expect(text).toContain("Indicative crosswalk");
    expect(text).toContain("not an audit verdict");
  });
});
