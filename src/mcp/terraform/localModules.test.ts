import { describe, expect, it } from "vitest";
import { localSourceFrom } from "#app/mcp/terraform/localModules";

describe("localSourceFrom", () => {
  it("writes a source relative to the calling directory", () => {
    expect(localSourceFrom("", "modules/s3")).toBe("./modules/s3");
    expect(localSourceFrom("env/dev", "modules/s3")).toBe("../../modules/s3");
    expect(localSourceFrom("env", "env/modules/s3")).toBe("./modules/s3");
    expect(localSourceFrom("modules/app", "modules/app/logging")).toBe("./logging");
    expect(localSourceFrom("modules/app/logging", "modules/app")).toBe("..");
  });
});
