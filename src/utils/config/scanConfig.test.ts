import { afterEach, describe, expect, it, vi } from "vitest";
import { log } from "#app/utils/cli";
import { resolveScanConfig } from "#app/utils/config/scanConfig";
import { resolveToolSelection } from "#app/utils/config/toolSelection";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("resolveScanConfig", () => {
  it("leaves every setting unset (the consumer's default) when nothing is configured", () => {
    const config = resolveScanConfig({}, {});
    expect(config).toMatchObject({
      scanScope: undefined,
      iacLanguages: undefined,
      severityThreshold: undefined,
      repeatedLiteralThreshold: undefined,
      identifierStyle: "off",
      naming: null,
      varFiles: undefined,
      requiredControls: undefined,
      blockOnInconclusive: false,
      gitleaks: false,
      terratest: false,
      terraformMcp: false,
      opentofuMcp: false,
      toolsEnabled: undefined,
    });
    // unset is the default allow-list, not "open"
    expect(config.toolsNetwork.base).toBe("deny");
  });

  it("reads each input, normalised", () => {
    const config = resolveScanConfig(
      {
        scan_scope: " Diff ",
        iac_languages: " terraform,cloudformation ",
        severity_threshold: "HIGH",
        repeated_literal_threshold: "3",
        identifier_style: "snake_case",
        var_files: "prod=prod.tfvars\n.=common.tfvars",
        required_controls: "CIS 2.1.1\nSOC2|CC6.1",
        block_on_inconclusive: "yes",
        gitleaks: "true",
        terratest: "1",
        terraform_mcp: "on",
        opentofu_mcp: "TRUE",
        tools_enabled: "tflint,-checkov",
        tools_network: "open",
      },
      {},
    );
    expect(config.scanScope).toBe("diff");
    expect(config.iacLanguages).toBe("terraform,cloudformation");
    expect(config.severityThreshold).toBe("high");
    expect(config.repeatedLiteralThreshold).toBe(3);
    expect(config.identifierStyle).toBe("snake_case");
    expect(config.varFiles).toEqual([
      { root: "prod", file: "prod.tfvars" },
      { root: "", file: "common.tfvars" },
    ]);
    expect(config.requiredControls).toEqual(["CIS 2.1.1", "SOC2|CC6.1"]);
    expect(config.blockOnInconclusive).toBe(true);
    expect([config.gitleaks, config.terratest, config.terraformMcp, config.opentofuMcp]).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(config.toolsEnabled?.explicit.get("tflint")).toBe(true);
    expect(config.toolsEnabled?.explicit.get("checkov")).toBe(false);
    expect(config.toolsNetwork.base).toBe("open");
  });

  it("falls back to the file for the keys it may set, and the input wins over it", () => {
    const file = {
      scan_scope: "diff",
      iac_languages: "terraform",
      severity_threshold: "critical",
      repeated_literal_threshold: "4",
      identifier_style: "snake_case",
      var_files: "a=a.tfvars",
      required_controls: "from-file",
      block_on_inconclusive: "true",
      tools_enabled: "-checkov",
    };
    const fromFile = resolveScanConfig({}, file);
    expect(fromFile).toMatchObject({
      scanScope: "diff",
      iacLanguages: "terraform",
      severityThreshold: "critical",
      repeatedLiteralThreshold: 4,
      identifierStyle: "snake_case",
      varFiles: [{ root: "a", file: "a.tfvars" }],
      requiredControls: ["from-file"],
      blockOnInconclusive: true,
    });
    expect(fromFile.toolsEnabled?.explicit.get("checkov")).toBe(false);

    const inputWins = resolveScanConfig(
      {
        scan_scope: "full",
        severity_threshold: "low",
        block_on_inconclusive: "false",
        tools_enabled: "checkov",
      },
      file,
    );
    expect(inputWins.scanScope).toBe("full");
    expect(inputWins.severityThreshold).toBe("low");
    expect(inputWins.blockOnInconclusive).toBe(false);
    expect(inputWins.toolsEnabled?.explicit.get("checkov")).toBe(true);
  });

  it("reads tools_network and the dedicated tool opt-ins from the input only", () => {
    // the file type has no such keys; a stray one is ignored rather than read
    const file = { tools_network: "open", gitleaks: "true" } as Record<string, string>;
    const config = resolveScanConfig({}, file);
    expect(config.toolsNetwork.base).toBe("deny");
    expect(config.gitleaks).toBe(false);
  });

  it("reads the naming block from the file", () => {
    expect(resolveScanConfig({}, { naming: JSON.stringify({}) }).naming).not.toBeNull();
    const warn = vi.spyOn(log, "warning").mockImplementation(() => {});
    expect(resolveScanConfig({}, { naming: "not json" }).naming).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("naming: could not be read"));
  });

  it("unions the local required controls with the org's, and stays unset when both are empty", () => {
    expect(
      resolveScanConfig({ required_controls: "a,b" }, {}, { orgRequiredControls: ["b", "c"] })
        .requiredControls,
    ).toEqual(["a", "b", "c"]);
    expect(resolveScanConfig({}, {}, { orgRequiredControls: ["org"] }).requiredControls).toEqual([
      "org",
    ]);
    expect(resolveScanConfig({}, {}, { orgRequiredControls: [] }).requiredControls).toBeUndefined();
  });

  describe("block_on_inconclusive with gate settings that could not be read", () => {
    it("blocks over the file's value when the input is unset", () => {
      const unreadable = vi.fn(() => true);
      const config = resolveScanConfig(
        {},
        { block_on_inconclusive: "false" },
        { gateConfigUnreadable: unreadable },
      );
      expect(config.blockOnInconclusive).toBe(true);
      expect(unreadable).toHaveBeenCalledOnce();
    });

    it("reads the file when the gate settings were readable", () => {
      const config = resolveScanConfig(
        {},
        { block_on_inconclusive: "false" },
        { gateConfigUnreadable: () => false },
      );
      expect(config.blockOnInconclusive).toBe(false);
    });

    it("does not ask when the input is set: the workflow's word stands", () => {
      const unreadable = vi.fn(() => true);
      const config = resolveScanConfig(
        { block_on_inconclusive: "false" },
        {},
        { gateConfigUnreadable: unreadable },
      );
      expect(config.blockOnInconclusive).toBe(false);
      expect(unreadable).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["scan_scope", { scan_scope: "partial" }, /invalid scan_scope/],
    ["severity_threshold", { severity_threshold: "severe" }, /invalid severity_threshold/],
    ["repeated_literal_threshold", { repeated_literal_threshold: "1" }, /at least 2/],
    ["block_on_inconclusive", { block_on_inconclusive: "maybe" }, /invalid block_on_inconclusive/],
    ["gitleaks", { gitleaks: "ture" }, /invalid gitleaks/],
    ["terraform_mcp", { terraform_mcp: "y" }, /invalid terraform_mcp/],
  ])("fails the run on an unreadable %s", (_name, inputs, message) => {
    expect(() => resolveScanConfig(inputs, {})).toThrow(message);
  });

  it("reports and leaves out what a style knob or a mapping cannot read", () => {
    const warn = vi.spyOn(log, "warning").mockImplementation(() => {});
    const config = resolveScanConfig(
      { identifier_style: "camel", var_files: "nofile,a=a.tfvars" },
      {},
    );
    expect(config.identifierStyle).toBe("off");
    expect(config.varFiles).toEqual([{ root: "a", file: "a.tfvars" }]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('identifier_style: unknown value "camel"'),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('var_files: "nofile" is not root=file'),
    );
  });

  it("is the input resolveToolSelection reads: naming a gated tool is its opt-in", () => {
    expect(resolveToolSelection(resolveScanConfig({}, {})).enabled("tflint")).toBe(false);
    expect(
      resolveToolSelection(resolveScanConfig({ tools_enabled: "tflint" }, {})).enabled("tflint"),
    ).toBe(true);
    expect(
      resolveToolSelection(resolveScanConfig({ gitleaks: "true" }, {})).enabled("gitleaks"),
    ).toBe(true);
  });
});
