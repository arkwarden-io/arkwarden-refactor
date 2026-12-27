import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildAssessment, renderAssessmentMarkdown } from "#app/mcp/assess";
import { buildCrosswalkReport } from "#app/mcp/crosswalk";
import type { LocalToolContext } from "#app/mcp/localContext";
import { buildConcernResult } from "#app/mcp/terraform/concernResult";
import { buildVerificationSummary } from "#app/mcp/terraform/verification";
import { buildConcern, groupConcerns, SEVERITY_RANK, sortConcerns } from "#app/scan/index";
import { parseRemediationCommand, STRATEGY_REPLY_HINT } from "#app/utils/github/remediationCommand";
import { withCommandScope } from "#app/utils/prompt/promptDirectives";

describe("parseRemediationCommand", () => {
  it("returns null when the body has no mention", () => {
    expect(parseRemediationCommand("please fix #abc123")).toBeNull();
    expect(parseRemediationCommand(undefined)).toBeNull();
  });

  it("parses `fix #<id>` and `fix <id>` into a concern command (lowercased)", () => {
    expect(parseRemediationCommand("@arkwarden fix #3a9f1c2")).toEqual({
      kind: "concern",
      concernRef: "3a9f1c2",
    });
    expect(parseRemediationCommand("@arkwarden fix ABCDEF12")).toEqual({
      kind: "concern",
      concernRef: "abcdef12",
    });
  });

  it("parses `fix all <sev>-severity` and `fix all <sev>`", () => {
    expect(parseRemediationCommand("@arkwarden fix all high-severity")).toEqual({
      kind: "severity",
      severity: "high",
    });
    expect(parseRemediationCommand("@arkwarden fix all low")).toEqual({
      kind: "severity",
      severity: "low",
    });
  });

  it("parses `fix <sev>-severity` without `all`", () => {
    expect(parseRemediationCommand("@arkwarden fix critical-severity")).toEqual({
      kind: "severity",
      severity: "critical",
    });
  });

  it("parses `fix all` as everything", () => {
    expect(parseRemediationCommand("@arkwarden fix all")).toEqual({
      kind: "all",
    });
  });

  it("parses a file target", () => {
    expect(parseRemediationCommand("@arkwarden fix modules/net/main.tf")).toEqual({
      kind: "file",
      file: "modules/net/main.tf",
    });
    expect(parseRemediationCommand("@arkwarden fix prod.tfvars")).toEqual({
      kind: "file",
      file: "prod.tfvars",
    });
  });

  it("tolerates surrounding prose and the [bot] suffix", () => {
    expect(
      parseRemediationCommand("hey @arkwarden[bot] please fix all medium-severity thanks"),
    ).toEqual({
      kind: "severity",
      severity: "medium",
    });
  });

  it("returns null for a mention that isn't a fix command", () => {
    expect(parseRemediationCommand("@arkwarden what's the status?")).toBeNull();
  });

  it("prefers `fix all <sev>` over a bare file/concern interpretation", () => {
    // "all" is a keyword, not a file/concern — must not be read as kind:file.
    expect(parseRemediationCommand("@arkwarden fix all")).toEqual({
      kind: "all",
    });
  });

  it("does NOT read prose 'fix all the bugs' as the fix-all command", () => {
    // regression: a non-severity word after "all" is prose, not a command.
    expect(parseRemediationCommand("@arkwarden please fix all the bugs")).toBeNull();
    expect(parseRemediationCommand("@arkwarden fix all outstanding issues")).toBeNull();
  });

  it("classifies a hex-named .tf file as a file, not a concern id", () => {
    // regression: `deadbeef.tf` stem is all-hex but it's a filename.
    expect(parseRemediationCommand("@arkwarden fix deadbeef.tf")).toEqual({
      kind: "file",
      file: "deadbeef.tf",
    });
    expect(parseRemediationCommand("@arkwarden fix 0badf00d.tfvars")).toEqual({
      kind: "file",
      file: "0badf00d.tfvars",
    });
  });

  it("still reads a bare hex id (no extension) as a concern", () => {
    expect(parseRemediationCommand("@arkwarden fix #deadbeef please")).toEqual({
      kind: "concern",
      concernRef: "deadbeef",
    });
  });
});

describe("parseRemediationCommand — bulk remediation", () => {
  it("parses `fix rule <rule-id>` into a rule command, preserving case", () => {
    expect(parseRemediationCommand("@arkwarden fix rule CKV_AWS_23")).toEqual({
      kind: "rule",
      ruleId: "CKV_AWS_23",
    });
    expect(parseRemediationCommand("@arkwarden fix rule terraform_required_version")).toEqual({
      kind: "rule",
      ruleId: "terraform_required_version",
    });
  });

  it("parses `fix all rule <rule-id>` and namespaced rule ids", () => {
    expect(parseRemediationCommand("hey @arkwarden fix all rule CKV2_AWS_6 please")).toEqual({
      kind: "rule",
      ruleId: "CKV2_AWS_6",
    });
    expect(parseRemediationCommand("@arkwarden fix rule trivy:AVD-AWS-0130")).toEqual({
      kind: "rule",
      ruleId: "trivy:AVD-AWS-0130",
    });
  });

  it("does not mistake the `rule` sweep for a severity / file / concern command", () => {
    // a rule id is not hex, not a severity word, not a *.tf file.
    const cmd = parseRemediationCommand("@arkwarden fix rule CKV_AWS_8");
    expect(cmd).toEqual({ kind: "rule", ruleId: "CKV_AWS_8" });
    // prose 'the rule about X' has a word between fix and rule → not a command.
    expect(parseRemediationCommand("@arkwarden please fix the rule about tags")).toBeNull();
  });
});

describe("parseRemediationCommand — strategy selection", () => {
  it("attaches a strategy label to a `fix #<id>` command (letter, upper-normalised)", () => {
    expect(parseRemediationCommand("@arkwarden fix #3a9f1c2 with strategy B")).toEqual({
      kind: "concern",
      concernRef: "3a9f1c2",
      strategy: "B",
    });
    expect(parseRemediationCommand("@arkwarden fix #3a9f1c2 using strategy a")).toEqual({
      kind: "concern",
      concernRef: "3a9f1c2",
      strategy: "A",
    });
  });

  it("accepts `option` / `approach` and a digit label", () => {
    expect(parseRemediationCommand("@arkwarden fix #deadbeef option 2")).toEqual({
      kind: "concern",
      concernRef: "deadbeef",
      strategy: "2",
    });
    expect(parseRemediationCommand("@arkwarden fix #deadbeef approach C")).toEqual({
      kind: "concern",
      concernRef: "deadbeef",
      strategy: "C",
    });
  });

  it("leaves strategy unset on a plain `fix #<id>`", () => {
    const result = parseRemediationCommand("@arkwarden fix #3a9f1c2");
    expect(result).toEqual({ kind: "concern", concernRef: "3a9f1c2" });
    expect((result as { strategy?: string }).strategy).toBeUndefined();
  });

  it("reads a bare strategy reply (concern comes from the thread)", () => {
    expect(parseRemediationCommand("@arkwarden strategy B")).toEqual({
      kind: "strategy",
      strategy: "B",
    });
    expect(parseRemediationCommand("@arkwarden let's go with option 3")).toEqual({
      kind: "strategy",
      strategy: "3",
    });
  });

  it("keeps an explicit #<id> when a strategy reply names one without `fix`", () => {
    expect(parseRemediationCommand("@arkwarden apply strategy A to #deadbeef")).toEqual({
      kind: "concern",
      concernRef: "deadbeef",
      strategy: "A",
    });
  });

  it("does not read prose as a strategy pick", () => {
    expect(parseRemediationCommand("@arkwarden this is a solid strategy overall")).toBeNull();
    expect(parseRemediationCommand("@arkwarden what's the best approach here?")).toBeNull();
  });

  it("round-trips the canonical reply hint through the parser", () => {
    const replied = STRATEGY_REPLY_HINT.replace("<concern-id>", "3a9f1c2").replace("<A|B|C>", "B");
    expect(parseRemediationCommand(replied)).toEqual({
      kind: "concern",
      concernRef: "3a9f1c2",
      strategy: "B",
    });
  });
});

describe("the concern id the Assess report's Top risks show", () => {
  it("round-trips: the id a Top risks line shows is the concern `fix #<id>` scopes the run to", () => {
    const concerns = [
      buildConcern({
        source: "trivy",
        rule: "AVD-AWS-0088",
        severity: "critical",
        category: "security",
        evidence: "unencrypted at rest",
        file: "modules/s3/main.tf",
        line: 7,
        remediation_hint: null,
      }),
      buildConcern({
        source: "checkov",
        rule: "CKV_AWS_18",
        severity: "high",
        category: "security",
        evidence: "no access logging",
        file: "logs.tf",
        line: 2,
        remediation_hint: null,
      }),
    ];
    const scorecard = buildAssessment(
      concerns,
      buildCrosswalkReport(
        concerns.map((c) => ({ id: c.id, rule_id: c.rule_id, evidence: c.evidence })),
      ),
      buildVerificationSummary(concerns, []),
    );
    const md = renderAssessmentMarkdown(scorecard);
    const groups = groupConcerns(concerns);
    for (const concern of concerns) {
      const line = md.split("\n").find((l) => l.includes(concern.rule_id)) ?? "";
      const shown = line.match(/`#([0-9a-f]+)`/)?.[1];
      expect(shown).toBe(concern.id);

      const command = parseRemediationCommand(`@arkwarden fix #${shown}`);
      expect(command).toEqual({ kind: "concern", concernRef: concern.id });
      const ref = command?.kind === "concern" ? command.concernRef : "";
      expect(concerns.find((c) => c.id === ref)).toBe(concern);
      // the run acts on the group the scan lists that id in
      expect(withCommandScope("task", command)).toContain(`concern id \`${concern.id}\``);
      expect(groups.filter((g) => g.concern_ids.includes(ref)).map((g) => g.file)).toEqual([
        concern.location.file,
      ]);
    }
  });

  it("names the finding the fix run keeps when two scanners report the same check on one resource", () => {
    // trivy and checkov flag the one bucket's encryption: the fix run's scan merges the two into
    // one concern, so the id of the one it drops is in no group and `fix #<id>` would act on nothing
    const concerns = sortConcerns([
      buildConcern({
        source: "trivy",
        rule: "AVD-AWS-0088",
        severity: "high",
        category: "security",
        evidence: "unencrypted at rest",
        file: "modules/s3/main.tf",
        line: 7,
        remediation_hint: null,
      }),
      buildConcern({
        source: "checkov",
        rule: "CKV_AWS_19",
        severity: "high",
        category: "security",
        evidence: "no server-side encryption",
        file: "modules/s3/main.tf",
        line: 7,
        remediation_hint: null,
      }),
    ]);
    const md = renderAssessmentMarkdown(
      buildAssessment(
        concerns,
        buildCrosswalkReport(
          concerns.map((c) => ({ id: c.id, rule_id: c.rule_id, evidence: c.evidence })),
        ),
        buildVerificationSummary(concerns, []),
      ),
    );
    const cwd = mkdtempSync(join(tmpdir(), "fix-id-"));
    try {
      // what terraform_scan hands the fix run: its groups and the ids in them
      const { groups } = buildConcernResult(
        { toolState: {}, payload: {}, tmpdir: tmpdir() } as unknown as LocalToolContext,
        concerns,
        { cwd, minRank: SEVERITY_RANK.low, grouping: "file", autonomyThreshold: "high" },
      );
      const scoped = new Set(groups.flatMap((g) => g.concern_ids));
      const shown = [...md.matchAll(/`#([0-9a-f]+)`/g)].map((m) => m[1] ?? "");
      expect(shown).toHaveLength(2);
      for (const id of shown) {
        const command = parseRemediationCommand(`@arkwarden fix #${id}`);
        const ref = command?.kind === "concern" ? command.concernRef : "";
        expect(scoped.has(ref), `#${ref} is in a group of the fix run's scan`).toBe(true);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
