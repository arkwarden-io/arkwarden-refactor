import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scanInterfaceHygiene } from "#app/mcp/terraform/moduleInterfaceRules";
import { parseNamingPolicy } from "#app/mcp/terraform/namingPolicy";
import { NATIVE_RULES, nativeRuleOf } from "#app/mcp/terraform/nativeRules";
import { scanNormalizationRules } from "#app/mcp/terraform/normalization";
import { parseTerraformPlanFile } from "#app/mcp/terraform/plan";
import {
  buildStandardsReport,
  conformingRules,
  observeConventions,
  RULES_WITH_SUBJECT,
  renderStandardsReportMarkdown,
  standardsReport,
} from "#app/mcp/terraform/standardsReport";
import type { SourceFile } from "#app/mcp/terraform/tree";
import type { Concern } from "#app/mcp/terraform/types";
import { scanVersionRequirements } from "#app/mcp/terraform/versionRequirements";

const f = (path: string, hcl: string): SourceFile => ({ path, hcl });

/** the pure half of the native pack — everything that needs no provider schema. */
const scan = (files: SourceFile[]): Concern[] => {
  return [
    ...scanVersionRequirements(files),
    ...scanNormalizationRules(files),
    ...scanInterfaceHygiene(files),
  ];
};

const report = (files: SourceFile[]) => buildStandardsReport(files, scan(files));

const ROOT = `terraform {
  required_version = "~> 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = "eu-west-2"
}`;

const CONFORMING: SourceFile[] = [
  f("main.tf", `${ROOT}\nmodule "s3" {\n  source = "./modules/s3"\n  name   = "b"\n}`),
  f(
    "modules/s3/main.tf",
    `variable "name" {
  description = "The bucket name"
  type        = string
}

output "arn" {
  description = "The bucket ARN"
  value       = aws_s3_bucket.this.arn
}

resource "aws_s3_bucket" "this" {
  bucket = var.name
}`,
  ),
];

const conventionOf = (files: SourceFile[], id: string) =>
  observeConventions(files).find((c) => c.id === id);

describe("no invented conventions", () => {
  // The test plan's headline assertion for suite RPT, and the single thing this
  // module exists to get right.
  it("reports `not-applicable` — never `followed` — for a dimension with nothing to observe", () => {
    // no module calls at all. "100% of modules are pinned" would be a claim
    // about zero modules, which is a claim with no evidence behind it.
    const c = conventionOf(
      [f("main.tf", `${ROOT}\nresource "aws_s3_bucket" "a" {}`)],
      "module-pinning",
    );
    expect(c?.verdict).toBe("not-applicable");
    expect(c?.total).toBe(0);
    expect(c?.evidence).toContain("nothing of this kind is declared");
  });

  it("never reports `followed` on a zero total, for ANY dimension", () => {
    // an empty tree: every dimension must abstain. A single dimension that said
    // "followed" here would be the whole failure mode in miniature.
    for (const c of observeConventions([f("main.tf", "")])) {
      expect(c.total, c.id).toBe(0);
      expect(c.verdict, c.id).toBe("not-applicable");
    }
  });

  it("counts a real convention it can see", () => {
    const c = conventionOf(CONFORMING, "typed-variables");
    expect(c?.verdict).toBe("followed");
    expect(c?.adopted).toBe(1);
    expect(c?.total).toBe(1);
  });

  it("calls a split practice `mixed` rather than picking a side", () => {
    const files = [
      f("main.tf", ROOT),
      f(
        "modules/m/main.tf",
        `variable "a" {\n  type = string\n}\nvariable "b" {}\nresource "aws_s3_bucket" "t" {}`,
      ),
    ];
    expect(conventionOf(files, "typed-variables")?.verdict).toBe("mixed");
  });

  it("scopes the documentation conventions to modules, like the rules do", () => {
    // a root's variables have no consumer, so "documented variables" is not a
    // convention the repository has any reason to hold.
    const files = [f("main.tf", `${ROOT}\nvariable "env" {\n  type = string\n}`)];
    expect(conventionOf(files, "documented-variables")?.verdict).toBe("not-applicable");
    // but the TYPE convention does apply to a root — same asymmetry as the rules.
    expect(conventionOf(files, "typed-variables")?.verdict).toBe("followed");
  });
});

describe("a rule that did not run is never `conforming`", () => {
  it("moves a blind rule out of conforming and into inconclusive", () => {
    const files = [f("main.tf", `${ROOT}\nresource "aws_s3_bucket" "a" {\n  bucket = "b"\n}`)];
    const blind = [
      {
        rules: ["deprecated-s3-bucket-argument", "secret-persisted-to-state"],
        reason: "provider schema unavailable",
      },
    ];
    const withSchema = buildStandardsReport(files, scan(files));
    const without = buildStandardsReport(files, scan(files), { blind });

    expect(withSchema.conforming.map((c) => c.rule)).toContain("deprecated-s3-bucket-argument");
    expect(without.conforming.map((c) => c.rule)).not.toContain("deprecated-s3-bucket-argument");
    expect(without.inconclusive.map((c) => c.rule)).toContain("deprecated-s3-bucket-argument");
    expect(without.inconclusive[0]?.reason).toBe("provider schema unavailable");
  });

  it("does not call a blind rule inconclusive when its subject is absent either", () => {
    // no S3 bucket in the tree: a missing provider schema does not make the
    // v4-split rule "inconclusive" here, it makes it irrelevant.
    const files = [f("main.tf", `${ROOT}\nresource "aws_kms_key" "k" {}`)];
    const r = buildStandardsReport(files, scan(files), {
      blind: [{ rules: ["deprecated-s3-bucket-argument"], reason: "no schema" }],
    });
    expect(r.inconclusive).toEqual([]);
  });

  it("says so in the headline rather than claiming a clean sweep", () => {
    const files = [f("main.tf", `${ROOT}\nresource "aws_s3_bucket" "a" {\n  bucket = "b"\n}`)];
    const md = renderStandardsReportMarkdown(
      buildStandardsReport(files, scan(files), {
        blind: [
          { rules: ["deprecated-s3-bucket-argument"], reason: "provider schema unavailable" },
        ],
      }),
    );
    expect(md).toContain("could not run — see **Not checked**");
    expect(md).toContain("### Not checked");
    expect(md).toContain("nothing was checked, so nothing passed");
  });
});

describe("conformingRules", () => {
  it("only lists a rule whose subject exists in the tree", () => {
    // no `aws_s3_bucket`, so the v4-split rule never looked and must not be
    // claimed as clean.
    const conforming = conformingRules(
      [f("main.tf", `${ROOT}\nresource "aws_kms_key" "k" {}`)],
      new Set(),
    );
    expect(conforming.map((c) => c.rule)).not.toContain("deprecated-s3-bucket-argument");
    expect(conforming.map((c) => c.rule)).toContain("missing-required-version");
  });

  it("drops a rule that DID fire", () => {
    const files = [f("main.tf", `${ROOT}\nresource "aws_s3_bucket" "a" {}`)];
    const found = new Set(["missing-required-version"]);
    expect(conformingRules(files, found).map((c) => c.rule)).not.toContain(
      "missing-required-version",
    );
  });

  it("claims nothing at all about an empty tree", () => {
    expect(conformingRules([f("main.tf", "")], new Set())).toEqual([]);
  });
});

describe("violations and convention departures are counted apart", () => {
  it("routes a `style` rule to departures and a defect rule to violations", () => {
    const files = [
      // no `terraform {}` block at all → the version rules fire (violations);
      // an untyped, undocumented module variable → style rules fire.
      f("main.tf", `provider "aws" {}\nresource "aws_s3_bucket" "a" {}`),
      f("modules/m/main.tf", `variable "n" {}\nresource "aws_s3_bucket" "t" {}`),
    ];
    const r = report(files);
    const vio = r.violations.map((v) => v.rule);
    const dep = r.convention_departures.map((d) => d.rule);
    expect(vio).toContain("missing-required-version");
    expect(dep).toContain("untyped-variable");
    // and never both ways round.
    expect(vio.some((v) => nativeRuleOf(v)?.category === "style")).toBe(false);
    expect(dep.every((d) => nativeRuleOf(d)?.category === "style")).toBe(true);
  });

  it("says in the rendered report that departures gate nothing", () => {
    const files = [
      f("main.tf", ROOT),
      f("modules/m/main.tf", `variable "n" {}\nresource "x" "y" {}`),
    ];
    const md = renderStandardsReportMarkdown(report(files));
    expect(md).toContain("### Convention departures");
    expect(md).toContain("cite no compliance control by design and gate nothing");
  });
});

describe("the test plan's assertions for suite RPT", () => {
  it("every violation reported maps to a native rule", () => {
    const files = [
      f("main.tf", `provider "aws" {}\nresource "aws_s3_bucket" "a" {}`),
      f("modules/m/main.tf", `variable "n" {}\nresource "aws_s3_bucket" "t" {}`),
    ];
    const r = report(files);
    for (const row of [...r.violations, ...r.convention_departures]) {
      expect(nativeRuleOf(row.rule), row.rule).not.toBeNull();
      expect(NATIVE_RULES.map((x) => x.id)).toContain(row.rule);
    }
  });

  it("the counts are stable across runs on an unchanged tree", () => {
    const files = [
      f("main.tf", `provider "aws" {}\nresource "aws_s3_bucket" "a" {}`),
      f("modules/m/main.tf", `variable "n" {}\nvariable "o" {}\nresource "aws_s3_bucket" "t" {}`),
    ];
    const a = report(files);
    const b = report(files);
    expect(b).toEqual(a);
    // and the RENDERING too: a handover document that reorders between runs
    // makes a diff of two reports unreadable.
    expect(renderStandardsReportMarkdown(b)).toBe(renderStandardsReportMarkdown(a));
  });

  it("orders rows by the REGISTRY, not by discovery", () => {
    // Asserted against NATIVE_RULES itself, not against a second run of the
    // same function: comparing two reports built the same way only proves the
    // code agrees with itself, and passes just as happily when the order is
    // reversed. A surviving mutant is how this was found.
    const files = [
      f("a.tf", `provider "aws" {}\nresource "aws_s3_bucket" "a" {}`),
      f("modules/m/main.tf", `variable "n" {}\nresource "aws_s3_bucket" "t" {}`),
    ];
    const registry = NATIVE_RULES.map((r) => r.id);
    const positions = (rows: { rule: string }[]) => rows.map((r) => registry.indexOf(r.rule));

    const r = report(files);
    expect(r.violations.length, "needs >1 row to constrain an order").toBeGreaterThan(1);
    expect(r.convention_departures.length).toBeGreaterThan(1);
    for (const rows of [r.violations, r.convention_departures]) {
      const at = positions(rows);
      expect(at).toEqual([...at].sort((x, y) => x - y));
    }
  });

  it("renders the same sequence whatever order the files arrive in", () => {
    const one = [
      f("a.tf", `provider "aws" {}\nresource "aws_s3_bucket" "a" {}`),
      f("modules/m/main.tf", `variable "n" {}\nresource "aws_s3_bucket" "t" {}`),
    ];
    const two = [one[1]!, one[0]!];
    expect(report(two).violations.map((v) => v.rule)).toEqual(
      report(one).violations.map((v) => v.rule),
    );
  });

  it("returns a clean result on a conforming repo, not filler findings", () => {
    const r = report(CONFORMING);
    expect(r.violations).toEqual([]);
    expect(r.convention_departures).toEqual([]);
    expect(r.summary.clean).toBe(true);
    expect(renderStandardsReportMarkdown(r)).toContain("**Conforming.**");
  });
});

describe("rendering", () => {
  it("marks a not-applicable row as not a pass", () => {
    const md = renderStandardsReportMarkdown(
      report([f("main.tf", `${ROOT}\nresource "x" "y" {}`)]),
    );
    expect(md).toContain("— not applicable");
    expect(md).toContain("it is not a pass");
  });

  it("reads as prose for a single instance", () => {
    // "1 of 1 root module declare" is the kind of thing a reader notices in the
    // first artefact they see.
    const md = renderStandardsReportMarkdown(report(CONFORMING));
    expect(md).toContain("1 of 1 root module declares `required_version`");
    expect(md).not.toContain("root module declare `required_version`");
  });
});

describe("gates the review added", () => {
  it("never calls committed-state-file conforming when git could not be asked", () => {
    // The failure this forbids is the one the module note calls the most
    // misleading thing a handover report could say: turning "we never looked"
    // into "we looked and it was fine". Its cause is independent of the
    // provider-schema gap, which is why `blind` is a list.
    const files = [{ path: "main.tf", hcl: 'resource "aws_s3_bucket" "b" {}' }];
    const blinded = buildStandardsReport(files, [], {
      blind: [{ rules: ["committed-state-file"], reason: "git is not available" }],
    });
    expect(blinded.conforming.map((c) => c.rule)).not.toContain("committed-state-file");
    const row = blinded.inconclusive.find((r) => r.rule === "committed-state-file");
    expect(row?.reason).toBe("git is not available");
  });

  it("gives each blind cause its own reason rather than one shared string", () => {
    const files = [{ path: "main.tf", hcl: 'resource "aws_s3_bucket" "b" {}' }];
    const report = buildStandardsReport(files, [], {
      blind: [
        { rules: ["deprecated-s3-bucket-argument"], reason: "provider schema unavailable" },
        { rules: ["committed-state-file"], reason: "git is not available" },
      ],
    });
    const reasonOf = (rule: string): string | undefined =>
      report.inconclusive.find((r) => r.rule === rule)?.reason;
    expect(reasonOf("deprecated-s3-bucket-argument")).toBe("provider schema unavailable");
    expect(reasonOf("committed-state-file")).toBe("git is not available");
  });

  it("every native rule has a declared subject — a new one cannot go unspoken", () => {
    // Same discipline as `baseRefConfig`'s key partition: the safe default here
    // is to UNDER-claim (a rule with no subject is never called conforming), and
    // the danger of a safe default is that nobody notices. A rule added to
    // NATIVE_RULES without deciding when its silence means anything would
    // silently never appear in this report at all.
    const undeclared = NATIVE_RULES.filter((r) => !RULES_WITH_SUBJECT.has(r.id)).map((r) => r.id);
    expect(undeclared).toEqual([]);
    // and nothing in the table that is not a rule — a stale entry after a
    // rename would sit there matching nothing forever.
    const ids = new Set(NATIVE_RULES.map((r) => r.id));
    expect([...RULES_WITH_SUBJECT].filter((id) => !ids.has(id))).toEqual([]);
  });

  it("a rule is never both conforming and reported", () => {
    const files = [
      f("main.tf", `provider "aws" {}\nresource "aws_s3_bucket" "a" {}`),
      f("modules/m/main.tf", `variable "n" {}\nresource "aws_s3_bucket" "t" {}`),
    ];
    const r = report(files);
    const reported = new Set([
      ...r.violations.map((v) => v.rule),
      ...r.convention_departures.map((d) => d.rule),
    ]);
    for (const c of r.conforming) expect(reported.has(c.rule), c.rule).toBe(false);
    for (const c of r.inconclusive) expect(reported.has(c.rule), c.rule).toBe(false);
  });

  it("conforming and inconclusive never overlap", () => {
    const files = [f("main.tf", `${ROOT}\nresource "aws_s3_bucket" "a" {\n  bucket = "b"\n}`)];
    const r = buildStandardsReport(files, scan(files), {
      blind: [{ rules: ["deprecated-s3-bucket-argument"], reason: "no schema" }],
    });
    const conforming = new Set(r.conforming.map((c) => c.rule));
    for (const c of r.inconclusive) expect(conforming.has(c.rule), c.rule).toBe(false);
  });

  it("the counts add up to the applicable set", () => {
    // violations + departures + conforming + inconclusive should account for
    // every applicable rule, or a rule is being dropped on the floor.
    const files = [
      f("main.tf", `provider "aws" {}\nresource "aws_s3_bucket" "a" {}`),
      f("modules/m/main.tf", `variable "n" {}\nresource "aws_s3_bucket" "t" {}`),
    ];
    const r = report(files);
    const accounted =
      r.violations.length +
      r.convention_departures.length +
      r.conforming.length +
      r.inconclusive.length;
    expect(accounted).toBe(r.summary.applicable_rules);
  });

  it("ignores concerns from other scanners entirely", () => {
    // The report is a rendering over OUR frozen rule set. A trivy finding has no
    // place in it, and must not be able to inflate a count or invent a row.
    const files = [f("main.tf", `${ROOT}\nresource "aws_s3_bucket" "a" {}`)];
    const foreign: Concern[] = [
      {
        ...scan([f("x.tf", `provider "aws" {}\nresource "aws_s3_bucket" "z" {}`)])[0]!,
        rule_id: "trivy:AVD-AWS-0088",
        source: "trivy",
      },
    ];
    const r = buildStandardsReport(files, foreign);
    expect(r.violations).toEqual([]);
    expect(r.convention_departures).toEqual([]);
  });
});

/**
 * `terraform fmt` is the one convention the CLI adjudicates for itself, so the
 * report has no native rule for it — and until it carried a row, a repository
 * with formatting drift read as one with none. The row owes the same three
 * answers every rule owes: it ran clean, it found departures, or it never ran.
 */
describe("the formatting row", () => {
  const unformatted = (file: string): Concern => ({
    id: `fmt|${file}`,
    source: "terraform-fmt",
    rule_id: "terraform-fmt:unformatted",
    severity: "low",
    category: "style",
    evidence: "File does not match `terraform fmt` canonical style.",
    location: { file, line: null },
    remediation_hint: null,
  });

  const withFmt = (formatting: { ran: boolean; concerns: Concern[]; skipped_reason?: string }) =>
    buildStandardsReport(CONFORMING, scan(CONFORMING), { formatting });

  it("reports a clean fmt run as conforming", () => {
    const r = withFmt({ ran: true, concerns: [] });
    expect(r.conforming.map((c) => c.rule)).toContain("terraform-fmt:unformatted");
    expect(r.convention_departures.map((d) => d.rule)).not.toContain("terraform-fmt:unformatted");
    expect(r.inconclusive).toEqual([]);
    expect(r.summary.clean).toBe(true);
  });

  it("rolls unformatted files into one convention departure row", () => {
    const r = withFmt({ ran: true, concerns: [unformatted("z.tf"), unformatted("a.tf")] });
    const row = r.convention_departures.find((d) => d.rule === "terraform-fmt:unformatted");
    expect(row?.count).toBe(2);
    // "where to start reading" is the first file in file order, not arrival order.
    expect(row?.first).toEqual({ file: "a.tf", line: null });
    expect(r.summary.convention_departures).toBe(2);
    expect(r.summary.clean).toBe(false);
    expect(r.conforming.map((c) => c.rule)).not.toContain("terraform-fmt:unformatted");
  });

  it("reports a fmt that could not run as inconclusive, never as conforming", () => {
    // terraform AND tofu absent, or the scanner gated off by `tools_enabled` —
    // either way nothing was checked, so nothing passed.
    const r = withFmt({ ran: false, concerns: [], skipped_reason: "disabled by tools_enabled" });
    expect(r.conforming.map((c) => c.rule)).not.toContain("terraform-fmt:unformatted");
    expect(r.convention_departures.map((d) => d.rule)).not.toContain("terraform-fmt:unformatted");
    expect(r.inconclusive).toContainEqual({
      rule: "terraform-fmt:unformatted",
      title: "Files match `terraform fmt` canonical style",
      reason: "disabled by tools_enabled",
    });
  });

  it("says nothing about formatting when the caller never ran fmt", () => {
    const r = buildStandardsReport(CONFORMING, scan(CONFORMING));
    const ids = [
      ...r.conforming.map((c) => c.rule),
      ...r.inconclusive.map((c) => c.rule),
      ...r.convention_departures.map((d) => d.rule),
    ];
    expect(ids).not.toContain("terraform-fmt:unformatted");
  });

  it("claims nothing about the formatting of an empty tree", () => {
    const r = buildStandardsReport([], [], { formatting: { ran: true, concerns: [] } });
    expect(r.conforming).toEqual([]);
    expect(r.summary.applicable_rules).toBe(0);
  });

  it("keeps the schema gap's reason attached to the schema rows", () => {
    // two independent reasons in one `inconclusive` list: printing only the
    // first would attribute one row's excuse to the other's.
    const files = [f("main.tf", `${ROOT}\nresource "aws_s3_bucket" "a" {\n  bucket = "b"\n}`)];
    const md = renderStandardsReportMarkdown(
      buildStandardsReport(files, scan(files), {
        blind: [
          { rules: ["deprecated-s3-bucket-argument"], reason: "provider schema unavailable" },
        ],
        formatting: {
          ran: false,
          concerns: [],
          skipped_reason: "terraform (or tofu) not installed",
        },
      }),
    );
    expect(md).toContain("*provider schema unavailable.*");
    expect(md).toContain("*terraform (or tofu) not installed.*");
    expect(md).toContain(
      "- `terraform-fmt:unformatted` — Files match `terraform fmt` canonical style",
    );
  });

  it("counts the row in the applicable set whichever way it lands", () => {
    for (const formatting of [
      { ran: true, concerns: [] },
      { ran: true, concerns: [unformatted("a.tf")] },
      { ran: false, concerns: [], skipped_reason: "not installed" },
    ]) {
      const r = withFmt(formatting);
      const accounted =
        r.violations.length +
        r.convention_departures.length +
        r.conforming.length +
        r.inconclusive.length;
      expect(accounted, JSON.stringify(formatting)).toBe(r.summary.applicable_rules);
    }
  });
});

/**
 * A truncated walk undermines BOTH halves of this report at once — a convention
 * counted off a fraction of the estate is not the estate's convention, and a
 * rule that found nothing in files it never saw has not found nothing. The
 * report has to say so, or a partial scan reads exactly like a clean one.
 */
describe("truncated workspace", () => {
  const TREE: SourceFile[] = [
    f("main.tf", `provider "aws" {}\nvariable "n" {\n  type = string\n}`),
  ];

  it("says nothing about coverage when the whole tree was read", () => {
    const r = buildStandardsReport(TREE, scan(TREE));
    expect(r.coverage_gap).toBeUndefined();
    expect(r.summary.complete).toBe(true);
    expect(r.summary.files_scanned).toBe(1);
  });

  it("marks the report incomplete and explains why", () => {
    const r = buildStandardsReport(TREE, scan(TREE), {
      truncated: { reason: "file-cap", cap: 2000, maxDepth: 8 },
    });
    expect(r.summary.complete).toBe(false);
    expect(r.coverage_gap).toContain("2000-file limit");
  });

  it("keeps `clean` a statement about what was scanned, paired with `complete`", () => {
    // `clean` is deliberately NOT forced false: "nothing found in what we read"
    // is the true sentence. It is `complete: false` that stops it being read as
    // "nothing wrong with the estate".
    const r = buildStandardsReport(TREE, [], {
      truncated: { reason: "max-depth", cap: 2000, maxDepth: 8 },
    });
    expect(r.summary.clean).toBe(true);
    expect(r.summary.complete).toBe(false);
  });
});

describe("the cloud-name rules and a supplied plan", () => {
  const PLAN = parseTerraformPlanFile(
    JSON.stringify({
      format_version: "1.2",
      resource_changes: [
        {
          address: "azurerm_storage_account.logs",
          mode: "managed",
          type: "azurerm_storage_account",
          name: "logs",
          change: {
            actions: ["create"],
            before: null,
            after: { name: "st-Prod" },
            after_unknown: {},
          },
        },
      ],
    }),
  );
  const run = (label: string) => {
    const dir = mkdtempSync(join(tmpdir(), "arkwarden-standards-"));
    writeFileSync(
      join(dir, "main.tf"),
      `resource "azurerm_storage_account" "${label}" {\n  name = "st\${var.env}"\n}\n`,
    );
    return standardsReport(dir, { naming: parseNamingPolicy("{}").policy, plan: PLAN });
  };

  it("is inconclusive for a planned bad name it cannot place, never conforming", async () => {
    const placed = await run("logs");
    expect(placed.violations.map((v) => v.rule)).toContain("name-invalid");
    const lost = await run("audit");
    expect(lost.conforming.map((c) => c.rule)).not.toContain("name-invalid");
    expect(lost.inconclusive.map((c) => c.rule)).toContain("name-invalid");
  });
});

describe("when the cloud-name rules have something to judge", () => {
  const applicable = (hcl: string) =>
    buildStandardsReport([f("main.tf", hcl)], [], {
      optedIn: ["name-invalid", "name-off-convention"],
    })
      .conforming.map((c) => c.rule)
      .filter((rule) => rule.startsWith("name-"));

  it("treats a Google Cloud or AWS resource as a subject, not only an azurerm one", () => {
    for (const type of ["azurerm_storage_account", "google_storage_bucket", "aws_s3_bucket"]) {
      expect(applicable(`resource "${type}" "a" {}`), type).toEqual([
        "name-invalid",
        "name-off-convention",
      ]);
    }
    expect(applicable(`resource "kubernetes_namespace" "a" {}`)).toEqual([]);
  });
});
