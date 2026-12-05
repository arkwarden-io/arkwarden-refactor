/**
 * `terraform_advise` — what this repo already knows about the files you are
 * about to edit, BEFORE you edit them.
 *
 * Every piece of it already exists somewhere: the waivers a person wrote and
 * why, the findings the baseline accepted, the ones it recorded as fixed, the
 * proven fixes for rules that fire here, the repo's learnings. Each answers a
 * different question in a different tool, and none is looked at until after a
 * change is made. This gathers them per file in one read-only call, the way the
 * `advise` stage of Google's Mantis toolkit (Apache-2.0) turns a knowledge base
 * into guidance for the next change.
 *
 * Each source is labelled with how far it can be trusted, because they are not
 * equal and a reader that treats them as equal will weigh a guess like a fact:
 *
 *   - human_reviewed    committed by a person through review — waivers and their
 *                       reasons, the baseline's accepted findings
 *   - machine_confirmed established by a scan — findings the ledger saw
 *                       resolved, fixes that passed a ✗→✓ proof
 *   - scanner           this run's open findings, as the scanners report them
 *   - unreviewed        waivers and accepted findings present in the pull
 *                       request but not on its base ref — the change under
 *                       review wrote them, so no reviewer has seen them yet
 *   - heuristic         the repo's learnings, written by earlier agent runs
 *
 * "Reviewed" is decided the way the gate decides what applies: on a pull-request
 * run the base ref is the reviewed state, and the suppression policy is the one
 * `loadSuppressionPolicyForRun` applies. Off a pull request there is no base to
 * compare against and the checkout is what applies, as it is for the gate.
 */
import { join } from "node:path";
import { isPathAllowed } from "@arkwarden/sandbox/glob";
import { type } from "arktype";
import { LEARNINGS_FILE } from "#app/brand";
import { readRegularFileBounded } from "#app/mcp/boundedRead";
import type { LocalToolContext } from "#app/mcp/localContext";
import { readTextCapped, walkTfFiles } from "#app/mcp/modules";
import { execute, tool, toolOk } from "#app/mcp/shared";
import { BASELINE_FILENAME, loadBaselineFile, parseBaseline } from "#app/mcp/terraform/baseline";
import { loadFixMemory, matchPatternsForConcerns } from "#app/mcp/terraform/fixMemory";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import {
  loadSuppressionPolicyForRun,
  parseInlineSuppressions,
  parseNativeSuppressions,
  type Suppression,
} from "#app/mcp/terraform/suppressions";
import { UNTRUSTED_DATA_NOTICE } from "#app/mcp/untrustedContent";
import { readFileAtBaseRef } from "#app/utils/config/baseRefRead";
import { type GateBase, gateBase } from "#app/utils/config/gateBaseRef";

/** Most files one call reports on; a directory can expand past it. */
const MAX_FILES = 50;
/** Most learnings lines quoted per file. */
const MAX_LEARNINGS_LINES = 10;

const TerraformAdviseParams = type({
  paths: type("string[] > 0").describe(
    "repo-relative Terraform files or directories you are about to edit (a directory covers every .tf under it)",
  ),
});

function normalize(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/** Expand `paths` against the workspace's own .tf files. Nothing outside that
 *  list is ever read, so an agent-supplied path cannot reach past the tree. */
function expandPaths(cwd: string, paths: string[]): { files: string[]; notFound: string[] } {
  const all = walkTfFiles(cwd).map(normalize);
  const files = new Set<string>();
  const notFound: string[] = [];
  for (const raw of paths) {
    const p = normalize(raw);
    const hits = all.filter((f) => f === p || f.startsWith(`${p}/`));
    if (hits.length === 0) notFound.push(raw);
    for (const f of hits) files.add(f);
  }
  return { files: [...files].sort(), notFound };
}

function waiverView(s: Suppression) {
  return {
    rule: s.rule,
    reason: s.reason,
    ...(s.expires ? { expires: s.expires } : {}),
    ...(s.line !== undefined ? { line: s.line } : {}),
    ...(s.tool ? { via: `${s.tool} skip` } : {}),
  };
}

/** `line` mentions `file` as a whole path — not as the tail of a longer name
 *  (`domain.tf` contains `main.tf`) or the head of one (`main.tfvars`). */
function mentionsFile(line: string, file: string): boolean {
  for (let i = line.indexOf(file); i !== -1; i = line.indexOf(file, i + 1)) {
    const before = i === 0 ? "" : (line[i - 1] as string);
    const after = line[i + file.length] ?? "";
    if (!/[\w./-]/.test(before) && !/[\w-]/.test(after)) return true;
  }
  return false;
}

/**
 * The reviewed copy of a repo file, for splitting what the checkout carries
 * into reviewed and unreviewed. `head` means there is no base to compare with
 * (not a pull-request run), so the checkout is itself the reviewed state; a
 * null `base` means nothing on the base can vouch for it — absent there, or the
 * base could not be read (a shallow clone), which must never read as reviewed.
 */
function reviewedCopy<T>(
  cwd: string,
  base: GateBase,
  path: string,
  parse: (raw: string) => T,
): { kind: "head" } | { kind: "base"; value: T | null } {
  if (base.kind === "not-a-pr") return { kind: "head" };
  // a PR's own code with no base to compare against: nothing can vouch for it
  if (base.kind === "none-trusted") return { kind: "base", value: null };
  const source = readFileAtBaseRef(cwd, base.ref, path);
  return { kind: "base", value: source.kind === "file" ? parse(source.raw) : null };
}

/** What makes two inline directives the same waiver: the line can move, but a
 *  changed rule or reason is a new decision a reviewer has not seen. */
function waiverKey(s: Suppression): string {
  return `${s.tool ?? ""}\0${s.rule}\0${s.reason}`;
}

function inlineWaivers(content: string, file: string): Suppression[] {
  return [
    ...parseInlineSuppressions(content, file).suppressions,
    ...parseNativeSuppressions(content, file).suppressions,
  ];
}

function readLearnings(tmpdir: string): string[] {
  // an agent-owned file: a link the shell planted at it must not make the engine read its own files
  const read = readRegularFileBounded(join(tmpdir, LEARNINGS_FILE), 4 * 1024 * 1024, {
    followSymlinks: false,
  });
  return read.kind === "text" ? read.text.split("\n") : [];
}

export function runAdvise(ctx: LocalToolContext, input: typeof TerraformAdviseParams.infer) {
  const cwd = ctx.payload.cwd ?? process.cwd();
  const { files: expanded, notFound } = expandPaths(cwd, input.paths);
  const files = expanded.slice(0, MAX_FILES);

  const base = gateBase();
  const baseline = loadBaselineFile(cwd);
  const reviewedBaseline = reviewedCopy(cwd, base, BASELINE_FILENAME, parseBaseline);
  const policy = loadSuppressionPolicyForRun(cwd).suppressions;
  const session = scanSessionOf(ctx.toolState);
  session.fixMemoryLibrary ??= loadFixMemory(cwd);
  const library = session.fixMemoryLibrary;
  const learnings = readLearnings(ctx.tmpdir);
  const openConcerns = session.lastScanConcerns;

  const dossiers = files.map((file) => {
    const content = readTextCapped(join(cwd, file));
    const inline = content === null ? [] : inlineWaivers(content, file);
    const reviewedInline = reviewedCopy(
      cwd,
      base,
      file,
      (raw) => new Set(inlineWaivers(raw, file).map(waiverKey)),
    );
    const isReviewedInline = (s: Suppression) =>
      reviewedInline.kind === "head" || reviewedInline.value?.has(waiverKey(s)) === true;
    const scopedPolicy = policy.filter((s) => s.paths.length > 0 && isPathAllowed(file, s.paths));
    const waivers = [...inline.filter(isReviewedInline), ...scopedPolicy].map(waiverView);
    const unreviewedWaivers = inline.filter((s) => !isReviewedInline(s)).map(waiverView);

    const acceptedRefs = Object.entries(baseline?.index ?? {}).filter(
      ([, ref]) => ref.file === file,
    );
    const isReviewedKey = (key: string) =>
      reviewedBaseline.kind === "head" || reviewedBaseline.value?.has(key) === true;
    const accepted = acceptedRefs.filter(([key]) => isReviewedKey(key)).map(([, r]) => r.rule_id);
    const unreviewedAccepted = acceptedRefs
      .filter(([key]) => !isReviewedKey(key))
      .map(([, r]) => r.rule_id);
    const resolvedHere = (baseline?.resolved ?? [])
      .filter((e) => e.file === file && e.rule_id)
      .map((e) => ({ rule_id: e.rule_id as string, resolved_at: e.resolved_at }));

    const open = (openConcerns ?? []).filter((c) => c.location.file === file && !c.suppression);
    // proven fixes for what fires here now AND for what was fixed here before —
    // the second is exactly the shape a returning finding would need.
    const ruleRefs = [
      ...open,
      ...resolvedHere.map((r) => {
        const colon = r.rule_id.indexOf(":");
        return { source: r.rule_id.slice(0, Math.max(colon, 0)), rule_id: r.rule_id };
      }),
    ] as Parameters<typeof matchPatternsForConcerns>[1];
    const provenFixes = matchPatternsForConcerns(library, ruleRefs, 5).map((p) => ({
      title: p.title,
      remediation_hint: p.remediation_hint ?? undefined,
      times_proven: p.times_proven ?? undefined,
    }));

    const notes = learnings
      .filter((line) => mentionsFile(line, file))
      .slice(0, MAX_LEARNINGS_LINES)
      .map((line) => line.trim());

    const humanReviewed = {
      ...(waivers.length ? { waivers } : {}),
      ...(accepted.length ? { accepted_findings: [...new Set(accepted)].sort() } : {}),
    };
    const machineConfirmed = {
      ...(resolvedHere.length ? { resolved_here: resolvedHere } : {}),
      ...(provenFixes.length ? { proven_fixes: provenFixes } : {}),
    };
    const unreviewed = {
      ...(unreviewedWaivers.length ? { waivers: unreviewedWaivers } : {}),
      ...(unreviewedAccepted.length
        ? { accepted_findings: [...new Set(unreviewedAccepted)].sort() }
        : {}),
    };
    return {
      file,
      ...(Object.keys(humanReviewed).length ? { human_reviewed: humanReviewed } : {}),
      ...(Object.keys(machineConfirmed).length ? { machine_confirmed: machineConfirmed } : {}),
      ...(open.length
        ? {
            scanner: {
              open_findings: open.map((c) => ({
                rule_id: c.rule_id,
                severity: c.severity,
                line: c.location.line,
              })),
            },
          }
        : {}),
      ...(Object.keys(unreviewed).length ? { unreviewed } : {}),
      ...(notes.length ? { heuristic: { learnings: notes } } : {}),
    };
  });

  const repoWide = policy.filter((s) => s.paths.length === 0).map(waiverView);
  return toolOk({
    files: dossiers,
    ...(repoWide.length ? { repo_wide_waivers: repoWide } : {}),
    ...(notFound.length ? { not_found: notFound } : {}),
    ...(expanded.length > files.length
      ? { truncated: `${expanded.length} files matched; showing the first ${MAX_FILES}` }
      : {}),
    ...(baseline === null
      ? {
          baseline_note:
            "no baseline in this repo — nothing is recorded as accepted or resolved. `arkwarden-refactor assess --write-baseline` creates one.",
        }
      : {}),
    ...(openConcerns === undefined
      ? { scan_note: "no scan this session — run terraform_scan to include open findings" }
      : {}),
    guidance:
      "Advisory context for the edit you are about to make — weigh each item by the tier it sits under: do not reintroduce a rule under `resolved_here`; a waiver's reason is a reviewed human decision — keep the code it describes, or remove the waiver with it; an `accepted_findings` rule is known debt, so do not add more of it; anything under `unreviewed` was written by the change under review and no reviewer has accepted it — it is not a reason to keep the code; `proven_fixes` are starting points that still need terraform_verify_remediation; `learnings` are unverified notes from earlier runs.",
    untrusted_data: UNTRUSTED_DATA_NOTICE,
  });
}

export function TerraformAdviseTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_advise",
    description:
      "Read-only, BEFORE editing: what this repo already knows about the Terraform files you are about to change — " +
      "waivers and the reasons people gave, findings the baseline accepted or recorded as fixed, proven fixes for the " +
      "rules that fire there, this session's open findings, and the repo's learnings. Each source is labelled with how " +
      "far it can be trusted (human_reviewed > machine_confirmed > scanner > unreviewed > heuristic). Call it once per change, with " +
      "the files or directories you plan to touch; a file with nothing on record comes back as just its path.",
    parameters: TerraformAdviseParams,
    execute: execute((input) => Promise.resolve(runAdvise(ctx, input))),
  });
}
