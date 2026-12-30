import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SARIF_FILE } from "#app/brand";
import { buildLocalContext } from "#app/mcp/buildLocalContext";
import { scanDiffForSecrets } from "#app/mcp/guardrails/secretScan";
import { gitBlobId } from "#app/mcp/terraform/emittedArtefacts";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { verifyBytes } from "#app/mcp/terraform/signing";
import { TerraformEmitEvidenceTool } from "#app/mcp/terraform/tools/emitEvidence";
import { TerraformEmitOscalTool } from "#app/mcp/terraform/tools/emitOscal";
import { TerraformEmitSarifTool } from "#app/mcp/terraform/tools/emitSarif";
import { TerraformEmitVexTool } from "#app/mcp/terraform/tools/emitVex";
import { TerraformModuleDocsTool } from "#app/mcp/terraform/tools/moduleDocs";

/**
 * End-to-end acceptance for the signed-evidence story: run the EMIT tools
 * against a real (empty) workspace, then verify the detached signature over
 * the exact bytes on disk — the same check `arkwarden-refactor verify-evidence` does.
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
  return mkdtempSync(join(tmpdir(), "arkwarden-emit-"));
}

type ExecutableTool = { execute: (args: object) => Promise<{ isError?: boolean }> };

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("terraform_emit_evidence (signing integration)", () => {
  it("with ARKWARDEN_SIGNING_KEY: writes bundle + .sig, and the signature verifies", async () => {
    const key = freshKey();
    vi.stubEnv("ARKWARDEN_SIGNING_KEY", key.b64);
    const cwd = workspace();
    const tool = TerraformEmitEvidenceTool(buildLocalContext({ cwd })) as unknown as ExecutableTool;

    const result = await tool.execute({});
    expect(result.isError).toBeUndefined();

    const bundlePath = join(cwd, "compliance", "arkwarden-evidence.json");
    const sigPath = `${bundlePath}.sig`;
    const bytes = readFileSync(bundlePath);
    const bundle = JSON.parse(bytes.toString("utf8"));
    expect(bundle.schema).toBe("arkwarden-evidence/v0.12");
    expect(bundle.signature.algorithm).toBe("Ed25519");
    expect(bundle.signature.public_key).toBe(key.publicPem);
    expect(bundle.signature.detached_signature).toBe("arkwarden-evidence.json.sig");
    // the detached signature covers the EXACT bytes written to disk.
    const sig = readFileSync(sigPath, "utf8");
    expect(verifyBytes(bytes, sig, key.publicPem)).toBe(true);
    // tamper → fails (what verify-evidence would report as FAILED).
    expect(verifyBytes(Buffer.concat([bytes, Buffer.from(" ")]), sig, key.publicPem)).toBe(false);
  });

  it("records the bundle and its signature as written, for the push guardrail", async () => {
    vi.stubEnv("ARKWARDEN_SIGNING_KEY", freshKey().b64);
    const cwd = workspace();
    const ctx = buildLocalContext({ cwd });
    await (TerraformEmitEvidenceTool(ctx) as unknown as ExecutableTool).execute({});

    const bundlePath = join(cwd, "compliance", "arkwarden-evidence.json");
    const recorded = scanSessionOf(ctx.toolState).emittedArtefacts ?? {};
    for (const path of [bundlePath, `${bundlePath}.sig`]) {
      expect(recorded[resolve(path)]).toEqual([gitBlobId(readFileSync(path, "utf8"))]);
    }
  });

  // a guarded push scans these files like any other: one it refuses can never reach a pull request
  it("writes no artefact that the secret scan of a push refuses", async () => {
    vi.stubEnv("ARKWARDEN_SIGNING_KEY", freshKey().b64);
    const cwd = workspace();
    writeFileSync(join(cwd, "main.tf"), 'resource "terraform_data" "a" {}\n');
    const ctx = buildLocalContext({ cwd });
    for (const tool of [
      TerraformEmitEvidenceTool,
      TerraformEmitOscalTool,
      TerraformEmitVexTool,
      TerraformEmitSarifTool,
    ]) {
      await (tool(ctx) as unknown as ExecutableTool).execute({});
    }

    const paths = Object.keys(scanSessionOf(ctx.toolState).emittedArtefacts ?? {});
    expect(paths.length).toBeGreaterThanOrEqual(4);
    for (const path of paths) {
      const lines = readFileSync(path, "utf8").split("\n");
      const diff = [`+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)];
      expect(scanDiffForSecrets(diff.join("\n"))).toEqual([]);
    }
  });

  it("without a key: explicit signature null and no .sig beside the bundle", async () => {
    vi.stubEnv("ARKWARDEN_SIGNING_KEY", "");
    const cwd = workspace();
    const tool = TerraformEmitEvidenceTool(buildLocalContext({ cwd })) as unknown as ExecutableTool;
    await tool.execute({});
    const bundlePath = join(cwd, "compliance", "arkwarden-evidence.json");
    const bundle = JSON.parse(readFileSync(bundlePath, "utf8"));
    expect(bundle.signature).toBeNull();
    expect(existsSync(`${bundlePath}.sig`)).toBe(false);
  });

  it("always records provenance — who produced the evidence, not just what was found (A.3)", async () => {
    vi.stubEnv("ARKWARDEN_SIGNING_KEY", "");
    const cwd = workspace();
    const tool = TerraformEmitEvidenceTool(buildLocalContext({ cwd })) as unknown as ExecutableTool;
    await tool.execute({});
    const bundle = JSON.parse(
      readFileSync(join(cwd, "compliance", "arkwarden-evidence.json"), "utf8"),
    );
    // a local MCP session has no agent of its own — the honest value is null,
    // never a fabricated model id.
    expect(bundle.provenance.model).toBeNull();
    expect(bundle.provenance.node).toBe(process.version);
    // only tools the integrity gate actually probed appear; each entry is
    // {tool, version|null} — nothing fabricated for a tool that never ran.
    expect(Array.isArray(bundle.provenance.scanners)).toBe(true);
  });

  it("records the operator's severity threshold and the scanned tree in the bundle's scope", async () => {
    vi.stubEnv("ARKWARDEN_SIGNING_KEY", "");
    const cwd = workspace();
    // A built-in resource: it names no provider, so no lock file belongs beside it. A
    // provider-backed one would make the count below depend on whether this machine ran
    // `terraform init` (which writes the lock file) or not (which fires missing-provider-lock-file).
    writeFileSync(join(cwd, "main.tf"), 'resource "terraform_data" "a" {}\n');
    const tool = TerraformEmitEvidenceTool(
      buildLocalContext({ cwd, severityThreshold: "medium" }),
    ) as unknown as ExecutableTool;
    await tool.execute({});
    const bundle = JSON.parse(
      readFileSync(join(cwd, "compliance", "arkwarden-evidence.json"), "utf8"),
    );
    expect(bundle.scope.severity_threshold).toBe("medium");
    expect(bundle.scope.omitted_below_threshold).toBe(0);
    expect(bundle.scope.scanned_tree_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("ignores a severity threshold the model passes: the emit tools do not accept one", async () => {
    vi.stubEnv("ARKWARDEN_SIGNING_KEY", "");
    const cwd = workspace();
    const tool = TerraformEmitEvidenceTool(buildLocalContext({ cwd })) as unknown as ExecutableTool;
    await tool.execute({ severity_threshold: "critical" });
    const bundle = JSON.parse(
      readFileSync(join(cwd, "compliance", "arkwarden-evidence.json"), "utf8"),
    );
    expect(bundle.scope.severity_threshold).toBe("low");
    // and the parameter is gone from the tool's schema, so the model is never offered it
    const { parameters } = tool as unknown as { parameters: { json?: unknown } };
    expect(JSON.stringify(parameters.json ?? parameters)).not.toContain("severity_threshold");
  });

  it("carries the drift statement into the signed bundle after detect_plan_drift ran", async () => {
    const key = freshKey();
    vi.stubEnv("ARKWARDEN_SIGNING_KEY", key.b64);
    // NB: no .tf files on purpose (matching the rest of this suite) — every
    // scanner skips instantly. The drifted address therefore reports as
    // `unlocated`, which the statement carries just as honestly as a located one.
    const cwd = workspace();
    writeFileSync(
      join(cwd, "plan.json"),
      JSON.stringify({
        format_version: "1.2",
        resource_changes: [
          // real drift, located in code:
          { address: "aws_instance.web", type: "aws_instance", change: { actions: ["update"] } },
          // a STATEFUL forget — the blind spot the signed claim must carry:
          {
            address: "aws_db_instance.main",
            type: "aws_db_instance",
            change: { actions: ["forget"] },
          },
          // pure provider-noise churn — filtered, auditable:
          {
            address: "aws_s3_bucket.logs",
            type: "aws_s3_bucket",
            change: {
              actions: ["update"],
              before: { tags_all: { a: "1" } },
              after: { tags_all: { a: "2" } },
            },
          },
        ],
      }),
    );
    const ctx = buildLocalContext({ cwd });
    const { DetectPlanDriftTool } = await import("#app/mcp/terraform/tools/detectPlanDrift");
    const driftTool = DetectPlanDriftTool(ctx) as unknown as ExecutableTool;
    const driftResult = await driftTool.execute({ path: "plan.json" });
    // the stateful forget escalates the DRIFT TOOL response itself to needs-human.
    expect(JSON.stringify(driftResult)).toContain("needs_human: true");
    expect(JSON.stringify(driftResult)).toContain("plan forgets STATEFUL resource");
    const emit = TerraformEmitEvidenceTool(ctx) as unknown as ExecutableTool;
    await emit.execute({});

    const bundlePath = join(cwd, "compliance", "arkwarden-evidence.json");
    const bytes = readFileSync(bundlePath);
    const bundle = JSON.parse(bytes.toString("utf8"));
    // the drift block is INSIDE the signed bytes — the whole claim.
    expect(bundle.drift.detected).toBe(1);
    expect(bundle.drift.items).toEqual([{ address: "aws_instance.web", kind: "modified" }]);
    expect(bundle.drift.unlocated).toBe(1);
    expect(bundle.drift.forgotten).toEqual([
      { address: "aws_db_instance.main", type: "aws_db_instance", stateful: true },
    ]);
    expect(bundle.drift.noise_filtered).toEqual([
      { address: "aws_s3_bucket.logs", kind: "modified", fields: ["tags_all"] },
    ]);
    expect(bundle.drift.asserts).toMatch(/1 resource\(s\) had drifted/);
    // and the signature covers those bytes.
    const sig = readFileSync(`${bundlePath}.sig`, "utf8");
    expect(verifyBytes(bytes, sig, key.publicPem)).toBe(true);
  });

  describe("reviewed_plan — b.4's opt-in proof, recorded rather than inferred", () => {
    const plannedTotals = { to_add: 3, to_change: 1, to_destroy: 0, destructive: 0 };

    it("refuses the claim when no plan ran this session", async () => {
      // a reviewed-plan claim with no plan to review is a lie, and the push gate
      // reads this marker — so it is refused loudly rather than recorded.
      vi.stubEnv("ARKWARDEN_SIGNING_KEY", "");
      const ctx = buildLocalContext({ cwd: workspace() });
      const tool = TerraformEmitEvidenceTool(ctx) as unknown as ExecutableTool;
      const result = await tool.execute({ reviewed_plan: true });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("NO terraform plan ran this session");
      expect(scanSessionOf(ctx.toolState).refactorReviewedPlan).toBeUndefined();
    });

    it("records the marker when a plan ran, and states the delta rather than denying the plan", async () => {
      vi.stubEnv("ARKWARDEN_SIGNING_KEY", "");
      const cwd = workspace();
      const ctx = buildLocalContext({ cwd });
      scanSessionOf(ctx.toolState).lastPlanTotals = plannedTotals;
      scanSessionOf(ctx.toolState).lastPlanFingerprint = "plan-of-this-tree";
      const tool = TerraformEmitEvidenceTool(ctx) as unknown as ExecutableTool;
      const result = await tool.execute({ reviewed_plan: true });
      expect(result.isError).toBeUndefined();
      // the marker the refactor proof gate reads — session-only — bound to the plan it reviewed.
      expect(scanSessionOf(ctx.toolState).refactorReviewedPlan).toBe(true);
      expect(scanSessionOf(ctx.toolState).refactorReviewedPlanFingerprint).toBe(
        "plan-of-this-tree",
      );
      // ...and NOT the Cloud-facing proposed-unproven flag: that would render a
      // plan-reviewed adoption on the dashboard as "shipped without a plan".
      expect(scanSessionOf(ctx.toolState).refactorProposedUnproven).toBeUndefined();

      const bundle = JSON.parse(
        readFileSync(join(cwd, "compliance", "arkwarden-evidence.json"), "utf8"),
      );
      // the wire verdict is unchanged (the enum lives in report-contract).
      expect(bundle.refactor.verdict).toBe("proposed-unproven");
      // the prose no longer claims no plan was run, and quotes the delta.
      expect(bundle.refactor.does_not_assert).not.toMatch(/no terraform plan was run/);
      expect(bundle.refactor.does_not_assert).toContain("+3 ~1 -0");
    });

    it("names the change from the pinned mode when the run never called select_mode", async () => {
      vi.stubEnv("ARKWARDEN_SIGNING_KEY", "");
      const cwd = workspace();
      const ctx = buildLocalContext({ cwd });
      ctx.payload = { ...ctx.payload, mode: "UpdateDependencies" };
      const tool = TerraformEmitEvidenceTool(ctx) as unknown as ExecutableTool;
      await tool.execute({ proposed_unproven: true });
      const bundle = readFileSync(join(cwd, "compliance", "arkwarden-evidence.json"), "utf8");
      expect(bundle).toContain("dependency version change");
    });

    it("still says 'no terraform plan was run' for the credential-free b.4 path", async () => {
      vi.stubEnv("ARKWARDEN_SIGNING_KEY", "");
      const cwd = workspace();
      const ctx = buildLocalContext({ cwd });
      const tool = TerraformEmitEvidenceTool(ctx) as unknown as ExecutableTool;
      await tool.execute({ proposed_unproven: true });
      expect(scanSessionOf(ctx.toolState).refactorProposedUnproven).toBe(true);
      const bundle = JSON.parse(
        readFileSync(join(cwd, "compliance", "arkwarden-evidence.json"), "utf8"),
      );
      expect(bundle.refactor.does_not_assert).toMatch(/no terraform plan was run/);
    });
  });
});

describe("terraform_emit_vex (tool path)", () => {
  it("writes a signed CycloneDX 1.7 document when the key is present", async () => {
    const key = freshKey();
    vi.stubEnv("ARKWARDEN_SIGNING_KEY", key.b64);
    const cwd = workspace();
    const tool = TerraformEmitVexTool(buildLocalContext({ cwd })) as unknown as ExecutableTool;

    const result = await tool.execute({});
    expect(result.isError).toBeUndefined();

    const vexPath = join(cwd, "compliance", "arkwarden-vex.cdx.json");
    const bytes = readFileSync(vexPath);
    const doc = JSON.parse(bytes.toString("utf8"));
    expect(doc.bomFormat).toBe("CycloneDX");
    expect(doc.specVersion).toBe("1.7");
    expect(Array.isArray(doc.vulnerabilities)).toBe(true);
    // the signed document is self-contained: the public key + fingerprint ride
    // inside the signed bytes, so an auditor holding only the file + .sig can verify.
    expect(doc.metadata.properties).toContainEqual({
      name: "arkwarden:signature:public_key",
      value: key.publicPem,
    });
    expect(verifyBytes(bytes, readFileSync(`${vexPath}.sig`, "utf8"), key.publicPem)).toBe(true);
  });

  it("a set-but-malformed key fails BEFORE any artefact is written — never an unsigned file left behind", async () => {
    vi.stubEnv("ARKWARDEN_SIGNING_KEY", Buffer.from("not a pem at all").toString("base64"));
    const cwd = workspace();
    const tool = TerraformEmitVexTool(buildLocalContext({ cwd })) as unknown as ExecutableTool;
    const result = await tool.execute({});
    expect(result.isError).toBe(true);
    expect(existsSync(join(cwd, "compliance", "arkwarden-vex.cdx.json"))).toBe(false);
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
    expect(readme).toContain("generated-by: arkwarden");
  });

  it("skips as module_unchanged on a cross-run refresh, and regenerates on a real module change", async () => {
    const cwd = workspace();
    const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "test");
    mkdirSync(join(cwd, "modules", "logging"), { recursive: true });
    writeFileSync(join(cwd, "modules", "logging", "main.tf"), MODULE_HCL);
    git("add", "-A");
    git("commit", "-qm", "module");
    const tool = TerraformModuleDocsTool(buildLocalContext({ cwd })) as unknown as ExecutableTool;

    const first = await tool.execute({
      module_dir: "modules/logging",
      moves: [{ from: "aws_s3_bucket.logs", to: "module.logging.aws_s3_bucket.logs" }],
      proposed_unproven: true,
    });
    expect(first.isError).toBeUndefined();
    const readmePath = join(cwd, "modules", "logging", "README.md");
    const generated = readFileSync(readmePath, "utf8");
    // land the README the way a merged PR would — its commit postdates the
    // footer's recorded git-head, which must NOT defeat the next run's skip.
    git("add", "-A");
    git("commit", "-qm", "docs");

    const rerun = (await tool.execute({ module_dir: "modules/logging" })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    expect(rerun.isError).toBeUndefined();
    expect(rerun.content[0]?.text).toContain("module_unchanged");
    // untouched — the committed provenance section survives the refresh run.
    expect(readFileSync(readmePath, "utf8")).toBe(generated);

    // a real change under the module dir still triggers regeneration.
    writeFileSync(
      join(cwd, "modules", "logging", "outputs.tf"),
      'output "extra" {\n  value = 1\n}\n',
    );
    git("add", "-A");
    git("commit", "-qm", "change");
    const regen = (await tool.execute({ module_dir: "modules/logging" })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    expect(regen.isError).toBeUndefined();
    expect(regen.content[0]?.text).not.toContain("module_unchanged");
    expect(readFileSync(readmePath, "utf8")).toContain("`extra`");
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

describe("emit tools never write through a link planted in the workspace", () => {
  const MODULE_HCL = 'variable "name" {\n  type = string\n}\n';

  /** a file outside the workspace the engine could overwrite, and a link to it */
  function plant(path: string, dangling = false): string {
    const outside = mkdtempSync(join(tmpdir(), "arkwarden-emit-outside-"));
    const victim = join(outside, "victim.txt");
    if (!dangling) writeFileSync(victim, "keep me");
    symlinkSync(victim, path);
    return victim;
  }

  it("terraform_module_docs refuses a README.md that is a link", async () => {
    const cwd = workspace();
    mkdirSync(join(cwd, "modules", "logging"), { recursive: true });
    writeFileSync(join(cwd, "modules", "logging", "main.tf"), MODULE_HCL);
    const victim = plant(join(cwd, "modules", "logging", "README.md"));
    const tool = TerraformModuleDocsTool(buildLocalContext({ cwd })) as unknown as ExecutableTool;

    const result = await tool.execute({ module_dir: "modules/logging" });

    expect(result.isError).toBe(true);
    expect(readFileSync(victim, "utf8")).toBe("keep me");
  });

  it("terraform_module_docs creates nothing through a dangling README.md link", async () => {
    const cwd = workspace();
    mkdirSync(join(cwd, "modules", "logging"), { recursive: true });
    writeFileSync(join(cwd, "modules", "logging", "main.tf"), MODULE_HCL);
    const victim = plant(join(cwd, "modules", "logging", "README.md"), true);
    const tool = TerraformModuleDocsTool(buildLocalContext({ cwd })) as unknown as ExecutableTool;

    const result = await tool.execute({ module_dir: "modules/logging" });

    expect(result.isError).toBe(true);
    expect(existsSync(victim)).toBe(false);
  });

  it("terraform_module_docs still rewrites a regular README.md in place", async () => {
    const cwd = workspace();
    mkdirSync(join(cwd, "modules", "logging"), { recursive: true });
    writeFileSync(join(cwd, "modules", "logging", "main.tf"), MODULE_HCL);
    writeFileSync(join(cwd, "modules", "logging", "README.md"), "stale");
    const tool = TerraformModuleDocsTool(buildLocalContext({ cwd })) as unknown as ExecutableTool;

    const result = await tool.execute({ module_dir: "modules/logging" });

    expect(result.isError).toBeUndefined();
    expect(readFileSync(join(cwd, "modules", "logging", "README.md"), "utf8")).toContain(
      "# `logging` module",
    );
  });

  // `resolveWithinCwd` already refuses a link that leaves the workspace; these links point INSIDE it,
  // which that check admits, so only the write itself can refuse them
  it("terraform_emit_sarif skips rather than writing through a link at the SARIF path", async () => {
    const cwd = workspace();
    const victim = join(cwd, "victim.txt");
    writeFileSync(victim, "keep me");
    symlinkSync(victim, join(cwd, SARIF_FILE));
    const tool = TerraformEmitSarifTool(buildLocalContext({ cwd })) as unknown as ExecutableTool;

    const result = await tool.execute({});

    expect(JSON.stringify(result)).toContain("sarif_write_failed");
    expect(readFileSync(victim, "utf8")).toBe("keep me");
  });

  it("terraform_emit_sarif does not quote a repeated literal that may be a password", async () => {
    const cwd = workspace();
    const marker = "Marker2026Value";
    const hcl = ["a", "b", "c"]
      .map((n) => `resource "aws_db_instance" "${n}" {\n  password = "${marker}"\n}\n`)
      .join("");
    writeFileSync(join(cwd, "main.tf"), hcl);
    const tool = TerraformEmitSarifTool(buildLocalContext({ cwd })) as unknown as ExecutableTool;

    await tool.execute({});

    const sarif = readFileSync(join(cwd, SARIF_FILE), "utf8");
    expect(sarif).toContain("repeated-literal");
    expect(sarif).not.toContain(marker);
  });

  it("terraform_emit_sarif creates nothing through a dangling link, and still writes a plain path", async () => {
    const cwd = workspace();
    const victim = join(cwd, "not-yet.txt");
    symlinkSync(victim, join(cwd, SARIF_FILE));
    const tool = TerraformEmitSarifTool(buildLocalContext({ cwd })) as unknown as ExecutableTool;

    await tool.execute({});
    expect(existsSync(victim)).toBe(false);

    const result = await tool.execute({ output_path: "out/findings.sarif" });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(readFileSync(join(cwd, "out", "findings.sarif"), "utf8")).version).toBe(
      "2.1.0",
    );
  });
});
