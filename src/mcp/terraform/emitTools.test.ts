import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildLocalContext } from "#app/mcp/localServer";
import { TerraformEmitEvidenceTool } from "#app/mcp/terraform/evidence";
import { TerraformModuleDocsTool } from "#app/mcp/terraform/moduleDocs";
import { verifyBytes } from "#app/mcp/terraform/signing";
import { TerraformEmitVexTool } from "#app/mcp/terraform/vex";

/**
 * End-to-end acceptance for the signed-evidence story: run the EMIT tools
 * against a real (empty) workspace, then verify the detached signature over
 * the exact bytes on disk — the same check `terramend verify-evidence` does.
 * The workspace has no Terraform on purpose: every scanner skips instantly,
 * so the pipeline is exercised without any external binary or network.
 */

function freshKey(): { b64: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    b64: Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" }).toString()).toString(
      "base64",
    ),
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "terramend-emit-"));
}

type ExecutableTool = { execute: (args: object) => Promise<{ isError?: boolean }> };

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("terraform_emit_evidence (signing integration)", () => {
  it("with TERRAMEND_SIGNING_KEY: writes bundle + .sig, and the signature verifies", async () => {
    const key = freshKey();
    vi.stubEnv("TERRAMEND_SIGNING_KEY", key.b64);
    const cwd = workspace();
    const tool = TerraformEmitEvidenceTool(buildLocalContext({ cwd })) as unknown as ExecutableTool;

    const result = await tool.execute({});
    expect(result.isError).toBeUndefined();

    const bundlePath = join(cwd, "compliance", "terramend-evidence.json");
    const sigPath = `${bundlePath}.sig`;
    const bytes = readFileSync(bundlePath);
    const bundle = JSON.parse(bytes.toString("utf8"));
    expect(bundle.schema).toBe("terramend-evidence/v0.2");
    expect(bundle.signature.algorithm).toBe("Ed25519");
    expect(bundle.signature.public_key).toBe(key.publicPem);
    expect(bundle.signature.detached_signature).toBe("terramend-evidence.json.sig");
    // the detached signature covers the EXACT bytes written to disk.
    const sig = readFileSync(sigPath, "utf8");
    expect(verifyBytes(bytes, sig, key.publicPem)).toBe(true);
    // tamper → fails (what verify-evidence would report as FAILED).
    expect(verifyBytes(Buffer.concat([bytes, Buffer.from(" ")]), sig, key.publicPem)).toBe(false);
  });

  it("without a key: explicit signature null and no .sig beside the bundle", async () => {
    vi.stubEnv("TERRAMEND_SIGNING_KEY", "");
    const cwd = workspace();
    const tool = TerraformEmitEvidenceTool(buildLocalContext({ cwd })) as unknown as ExecutableTool;
    await tool.execute({});
    const bundlePath = join(cwd, "compliance", "terramend-evidence.json");
    const bundle = JSON.parse(readFileSync(bundlePath, "utf8"));
    expect(bundle.signature).toBeNull();
    expect(existsSync(`${bundlePath}.sig`)).toBe(false);
  });
});

describe("terraform_emit_vex (tool path)", () => {
  it("writes a signed CycloneDX 1.6 document when the key is present", async () => {
    const key = freshKey();
    vi.stubEnv("TERRAMEND_SIGNING_KEY", key.b64);
    const cwd = workspace();
    const tool = TerraformEmitVexTool(buildLocalContext({ cwd })) as unknown as ExecutableTool;

    const result = await tool.execute({});
    expect(result.isError).toBeUndefined();

    const vexPath = join(cwd, "compliance", "terramend-vex.cdx.json");
    const bytes = readFileSync(vexPath);
    const doc = JSON.parse(bytes.toString("utf8"));
    expect(doc.bomFormat).toBe("CycloneDX");
    expect(doc.specVersion).toBe("1.6");
    expect(Array.isArray(doc.vulnerabilities)).toBe(true);
    expect(verifyBytes(bytes, readFileSync(`${vexPath}.sig`, "utf8"), key.publicPem)).toBe(true);
  });
});

describe("terraform_module_docs (tool path)", () => {
  const MODULE_HCL = `
variable "bucket_name" {
  type        = string
  description = "Name of the log bucket"
}

output "bucket_arn" {
  description = "ARN of the created bucket"
  value       = aws_s3_bucket.logs.arn
}
`;

  it("writes the evidence-backed README into the module dir", async () => {
    const cwd = workspace();
    mkdirSync(join(cwd, "modules", "logging"), { recursive: true });
    writeFileSync(join(cwd, "modules", "logging", "main.tf"), MODULE_HCL);
    // buildLocalContext enables docs (a local user invoking the tool asked for
    // the write; there is no push surface for the allow-list to gate).
    const tool = TerraformModuleDocsTool(buildLocalContext({ cwd })) as unknown as ExecutableTool;

    const result = await tool.execute({
      module_dir: "modules/logging",
      moves: [{ from: "aws_s3_bucket.logs", to: "module.logging.aws_s3_bucket.logs" }],
      proposed_unproven: true,
    });
    expect(result.isError).toBeUndefined();

    const readme = readFileSync(join(cwd, "modules", "logging", "README.md"), "utf8");
    expect(readme).toContain("# `logging` module");
    expect(readme).toContain("| `bucket_name` | `string` | **yes** | Name of the log bucket |");
    expect(readme).toContain("Verdict: `proposed-unproven`");
    expect(readme).toContain("- `aws_s3_bucket.logs` → `module.logging.aws_s3_bucket.logs`");
    expect(readme).toContain("generated-by: terramend");
  });

  it("skips with docs_disabled when the docs input is off (the action default)", async () => {
    const cwd = workspace();
    mkdirSync(join(cwd, "modules", "logging"), { recursive: true });
    writeFileSync(join(cwd, "modules", "logging", "main.tf"), MODULE_HCL);
    const ctx = buildLocalContext({ cwd });
    ctx.payload.docs = false;
    const tool = TerraformModuleDocsTool(ctx) as unknown as ExecutableTool;

    const result = (await tool.execute({ module_dir: "modules/logging" })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toContain("docs_disabled");
    expect(existsSync(join(cwd, "modules", "logging", "README.md"))).toBe(false);
  });
});
