import { globToRegex } from "@arkwarden/sandbox/glob";
import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { initUpgradeFor } from "#app/mcp/terraform/initUpgrade";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { proofTreeFingerprint } from "#app/mcp/terraform/treeFingerprint";
import { UNTRUSTED_DATA_NOTICE } from "#app/mcp/untrustedContent";
import {
  checkArgumentsAgainstSchema,
  collectProviderRequirements,
  dedupe,
  initArtefacts,
  initFailures,
  removeNewInitArtefacts,
  resolveModuleCredentialEnv,
  resolveRoots,
  resolveToolSelection,
  scanFmt,
  scanTflint,
  scanValidate,
  skipped,
  sortConcerns,
} from "#app/scan/index";

const TerraformValidateParams = type({
  "paths?": type.string
    .array()
    .describe(
      "optional list of file globs/paths to limit fmt+lint to; omit to check the whole workspace",
    ),
});

export interface ValidateScanners {
  scanFmt: typeof scanFmt;
  scanValidate: typeof scanValidate;
  scanTflint: typeof scanTflint;
  collectProviderRequirements: typeof collectProviderRequirements;
  checkArgumentsAgainstSchema: typeof checkArgumentsAgainstSchema;
  initFailures: typeof initFailures;
}

const realScanners: ValidateScanners = {
  scanFmt,
  scanValidate,
  scanTflint,
  collectProviderRequirements,
  checkArgumentsAgainstSchema,
  initFailures,
};

/** does `file` (relative to the workspace) fall under one of `paths`: a glob, a file or a directory? */
function underPaths(file: string, paths: readonly string[]): boolean {
  const rel = file.replace(/\\/g, "/").replace(/^\.\//, "");
  return paths.some((p) => {
    const path = p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    return rel === path || rel.startsWith(`${path}/`) || globToRegex(path).test(rel);
  });
}

/** the tree fingerprint, or undefined when it cannot be read: a binding that is not there is stale */
function fingerprintOrUndefined(cwd: string): string | undefined {
  try {
    return proofTreeFingerprint(cwd);
  } catch {
    return undefined;
  }
}

export async function runValidate(
  ctx: LocalToolContext,
  scanners: ValidateScanners = realScanners,
  paths?: readonly string[],
) {
  const cwd = ctx.payload.cwd ?? process.cwd();
  // honour the same licence gate + module-fetch credential as
  // terraform_scan: tflint (MPL-2.0) runs only when opted in; validate's init
  // gets the credential so a private cross-repo module resolves.
  const selection = resolveToolSelection(ctx.payload);
  const terraformEnv = resolveModuleCredentialEnv(ctx.payload, {
    sshKeyDir: ctx.tmpdir,
  });
  // `terraform validate` runs per-root (multi-root aware); fmt + tflint are
  // recursive over the whole tree.
  const artefactsBefore = initArtefacts(cwd);
  // the tree this call checks: taken BEFORE the first scanner, and the verdict is recorded for the
  // push gates only if the tree still hashes to it afterwards (see below)
  const treeBefore = fingerprintOrUndefined(cwd);
  const fmtOutcome = await scanners.scanFmt(cwd);
  const validateOutcome = await scanners.scanValidate(cwd, terraformEnv, initUpgradeFor(ctx));
  // the SAME egress directive as terraform_scan: without it, a validate call
  // would spawn tflint (and its network-fetching `--init`, memoised per dir)
  // with open egress under `tools_network: deny` — and whichever call inits
  // first wins for the rest of the process.
  const tflintOutcome = selection.enabled("tflint")
    ? await scanners.scanTflint(cwd, ctx.payload.toolsNetwork)
    : skipped("tflint", selection.offReason("tflint") ?? "disabled by tools_enabled");

  // PRE-EXISTING `terraform fmt` drift (captured by the pre-fix scan, before
  // any edit) is not this run's to fix: forcing a whole-file reformat to
  // clear style drift the file already had is exactly what bloats a scoped
  // remediation diff. Such drift is surfaced as advisory `preexisting_fmt_drift`
  // and kept out of the `passed` gate; only NEW drift (a file the agent's
  // edit left unformatted) gates. With no baseline captured (validate called
  // before any scan), fall back to gating on all drift — pre-change behaviour.
  // `paths` limits fmt and lint, as its description says; `terraform validate` is per root and not narrowed
  const inScope = (c: (typeof fmtOutcome.concerns)[number]) =>
    !paths || paths.length === 0 || underPaths(c.location.file, paths);
  const baselineDrift = scanSessionOf(ctx.toolState).baselineFmtDriftFiles;
  const isPreexisting = (c: (typeof fmtOutcome.concerns)[number]) =>
    baselineDrift?.includes(c.location.file) ?? false;
  const gatingFmtConcerns = fmtOutcome.concerns.filter((c) => !isPreexisting(c) && inScope(c));
  const preexistingFmtDrift = [
    ...new Set(
      fmtOutcome.concerns.filter((c) => isPreexisting(c) && inScope(c)).map((c) => c.location.file),
    ),
  ];

  const remaining = sortConcerns(
    dedupe([
      ...gatingFmtConcerns,
      ...validateOutcome.concerns,
      ...tflintOutcome.concerns.filter(inScope),
    ]),
  );
  const ran = [fmtOutcome, validateOutcome, tflintOutcome]
    .filter((c) => c.ran)
    .map((c) => c.source);
  // count of roots where terraform ran but `validate -json` couldn't be
  // parsed — a real failure, not a clean tree. We genuinely don't know if
  // those roots are valid, so `passed` must fail closed below rather than
  // silently treating an un-validated root as passing.
  const unvalidatedRoots = validateOutcome.unvalidated ?? 0;
  // tflint was asked for (not switched off by `tools_enabled`) and did not run: not installed,
  // crashed, or no readable report. A lint pass that never happened is not a clean one.
  const tflintNotRun =
    selection.enabled("tflint") && !tflintOutcome.ran
      ? (tflintOutcome.skipped_reason ?? "tflint did not run")
      : undefined;
  // roots whose init failed validated without their modules and providers, so
  // a clean list there checked almost nothing — a module bump the provider pin
  // cannot satisfy reads exactly like a pass unless this is said
  const initFailed = scanners.initFailures(cwd);
  // surface the pinned provider majors so the fix targets the right
  // argument schema (deterministic, read straight from required_providers).
  const providers = scanners.collectProviderRequirements(cwd);
  const roots = resolveRoots(cwd).map((r) => r.relDir || ".");
  // cross-check the arguments actually written in the workspace
  // against the INSTALLED provider's schema, so an argument that's invalid
  // for the pinned provider major (a "correct" fix for the wrong version) is
  // caught here, before the PR, instead of surfacing as a `plan` failure.
  // Deterministic and degrades green (omitted) when the schema isn't
  // available (terraform not installed / dir not init-ed).
  const schemaCheck = scanners.checkArgumentsAgainstSchema(cwd);
  // the schema was read from what init installed; left behind, it blocks the push
  removeNewInitArtefacts(cwd, artefactsBefore, "terraform_validate");
  const passed =
    remaining.length === 0 &&
    unvalidatedRoots === 0 &&
    initFailed.length === 0 &&
    tflintNotRun === undefined;
  // What the push and PR gates record is a verdict about the WHOLE tree, whatever `paths` narrowed
  // the report to, and only when fmt and validate actually ran: a validate that never ran (terraform
  // absent, an untrusted fork's tree) has found nothing, which is not a pass. tflint switched off by
  // `tools_enabled` is the operator's choice and is not a blocker; one asked for that did not run is.
  const gateRemaining = dedupe([
    ...fmtOutcome.concerns.filter((c) => !isPreexisting(c)),
    ...validateOutcome.concerns,
    ...tflintOutcome.concerns,
  ]);
  const gateBlockers = [
    ...(fmtOutcome.ran
      ? []
      : [`terraform fmt did not run (${fmtOutcome.skipped_reason ?? "no reason given"})`]),
    ...(validateOutcome.ran
      ? []
      : [
          `terraform validate did not run (${validateOutcome.skipped_reason ?? "no reason given"})`,
        ]),
    ...(tflintNotRun === undefined ? [] : [`tflint did not run (${tflintNotRun})`]),
    ...(unvalidatedRoots > 0 || initFailed.length > 0
      ? ["a Terraform root could not be validated (see init_failed / validate_incomplete)"]
      : []),
    ...(gateRemaining.length > 0 ? [`${gateRemaining.length} issue(s) over the whole tree`] : []),
  ];
  // bound to the tree it ran on: the fingerprint from before the scanners, kept only when the tree
  // is unchanged now that init's artefacts are gone. A throw at either end, or a change in between
  // (the scanners and `init` run code from the checkout), leaves it undefined = stale, never a pass
  // for a tree nobody checked.
  const treeAfter = fingerprintOrUndefined(cwd);
  const treeFingerprint =
    treeBefore !== undefined && treeBefore === treeAfter ? treeBefore : undefined;
  scanSessionOf(ctx.toolState).validation = {
    passed: gateBlockers.length === 0,
    tree_fingerprint: treeFingerprint,
  };
  return toolOk({
    // `passed` stays gated on fmt + validate + tflint only — those are
    // authoritative (fmt counts only NEW drift; see preexisting_fmt_drift).
    // The schema cross-check is a high-signal ADVISORY (a conservative HCL
    // parse), surfaced separately so a parser edge case can never wrongly
    // block a valid fix. Fails closed when a root ran but couldn't be
    // validated: an un-validated root is "unknown", not "clean".
    passed,
    // what the push and PR gates recorded from this call: the whole tree, not `paths`, and only when
    // fmt and validate ran. Empty = recorded as a pass.
    gate_blockers: gateBlockers,
    checks_ran: ran,
    // true when ≥1 Terraform root could not be validated (terraform ran but
    // its `-json` output was unparseable). When set, `passed` is false even
    // with no remaining_issues — re-run after fixing the root's init/state,
    // or inspect it by hand; do NOT treat the clean issue list as a pass.
    validate_incomplete: unvalidatedRoots > 0 || initFailed.length > 0,
    // set only when `terraform validate` was refused because the tree is untrusted
    // (a fork's code): the reason, in words that say "not run". `passed` is false
    // then too, through `unvalidated` above — never a pass by absence.
    ...(validateOutcome.skipped_reason?.startsWith("not run:")
      ? { validate_not_run: validateOutcome.skipped_reason }
      : {}),
    // set when tflint was asked for and did not run: `passed` is false then, never a pass by absence
    ...(tflintNotRun === undefined ? {} : { tflint_not_run: tflintNotRun }),
    // the roots whose `terraform init` failed, with init's error — fix what it
    // names (often a version constraint the change made unsatisfiable) before
    // anything else; their validate result means nothing until then.
    init_failed: initFailed,
    remaining_issues: remaining,
    // ADVISORY (does not gate `passed`): files that already failed
    // `terraform fmt` at the pre-fix baseline. Reformatting them would pull
    // unrelated lines into a scoped fix — leave them, or sweep repo-wide
    // formatting in a separate `fix rule terraform-fmt` PR.
    preexisting_fmt_drift: preexistingFmtDrift,
    providers,
    // arguments written in the workspace that are NOT in the
    // installed provider's schema (would break `plan` on the pinned major).
    // `schema_checked` is false when the schema was unavailable (terraform
    // not installed / dir not init-ed) — then `unknown_arguments` is empty
    // and you should rely on `terraform_plan` to catch a bad argument.
    schema_checked: schemaCheck.checked,
    unknown_arguments: schemaCheck.unknown_arguments,
    // the Terraform roots `validate` covered (each was init+validate'd).
    roots_validated: roots,
    // LLM01. `remaining_issues[].evidence` is a `terraform validate` diagnostic
    // or a tflint message, and both quote the workspace's own HCL back — an
    // identifier, a string literal, a heredoc. Same channel as the other
    // concern-producing tools; see `mcp/untrustedContent.ts`.
    untrusted_data: UNTRUSTED_DATA_NOTICE,
  });
}

export function TerraformValidateTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_validate",
    description:
      "Fast pre-PR gate. Runs `terraform fmt -check`, `terraform validate` (per Terraform root — " +
      "multi-root aware, see `roots_validated`), and `tflint` over the " +
      "workspace and returns whether the Terraform is well-formed and idiomatic. Also reports `providers` " +
      "— the pinned provider requirements (name + source + version constraint + resolved `major`): " +
      "honour the pinned major when writing a fix, because argument names and valid blocks differ across " +
      "provider majors, and a 'correct' fix for the wrong major just breaks `plan`. Call this AFTER " +
      "applying a fix and BEFORE opening a PR — never open a PR whose `terraform_validate` did not pass.",
    parameters: TerraformValidateParams,
    execute: execute(async ({ paths }) => runValidate(ctx, undefined, paths)),
  });
}
