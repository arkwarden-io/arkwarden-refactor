import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveWithinCwd } from "@arkwarden/sandbox/pathSafety";
import { writeHarnessFile } from "@arkwarden/sandbox/seal";
import { type } from "arktype";
import type { LocalToolContext } from "#app/mcp/localContext";
import { execute, tool, toolOk, toolSkip } from "#app/mcp/shared";
import {
  buildModuleReadme,
  type ModuleDocsVerdict,
  readFooterGitHead,
} from "#app/mcp/terraform/moduleDocs";
import { refactorProofForTree } from "#app/mcp/terraform/proofBinding";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";
import { collectModuleInterface } from "#app/scan/index";
import { log } from "#app/utils/cli";
import { gitExec } from "#app/utils/gitExec";

const TerraformModuleDocsParams = type({
  module_dir: type.string.describe(
    "the module's repo-relative dir (the one the refactor created/adopted, e.g. 'modules/logging').",
  ),
  "moves?": type({ from: "string", to: "string" })
    .array()
    .describe(
      "the relocated addresses (from terraform_generate_moved / the equivalence check) — rendered as the provenance list. Omit for a non-refactor regeneration.",
    ),
  "proposed_unproven?": type("boolean").describe(
    "set true when documenting a b.4 third-party adoption shipped WITHOUT a plan, so the README records the `proposed-unproven` verdict. Ignored when an equivalence proof was recorded this run.",
  ),
});

export function TerraformModuleDocsTool(ctx: LocalToolContext) {
  return tool({
    name: "terraform_module_docs",
    description:
      "Write/refresh an EVIDENCE-BACKED README for a module the refactor created or adopted (call only " +
      "when the `docs` input is enabled). Do not hand-write module docs: this tool builds the README " +
      "exclusively from tool results — an interface table parsed from the module's real " +
      "`variable`/`output` blocks (HCL descriptions verbatim, never invented), the relocated-address " +
      "list you pass in `moves`, and the equivalence verdict recorded this run (worded exactly as the " +
      "evidence layer: equivalence-proven / equivalence-failed / proposed-unproven — never 'behaviour " +
      "preserved' without a passing proof). Deterministic (same inputs ⇒ identical bytes) and " +
      "incremental: when the existing README's footer git-head shows no change under the module dir, it " +
      "skips instead of rewriting. Writes ONLY `<module_dir>/README.md`; pushes are fenced to " +
      "`modules/**/README.md` + `docs/arkwarden/**/*.md` by the docs allow-list carve-out.",
    parameters: TerraformModuleDocsParams,
    // writes a file that lands in the PR diff — a mutating tool for subagent purposes.
    mutates: true,
    reach: "local",
    execute: execute(async ({ module_dir, moves, proposed_unproven }) => {
      const cwd = ctx.payload.cwd ?? process.cwd();
      if (ctx.payload.docs !== true) {
        return toolSkip(
          "docs_disabled",
          "the `docs` input is not enabled for this run — module README writes are opt-in (set `docs: true` on the action)",
        );
      }
      // SECURITY: confine the agent-supplied module dir to the workspace.
      const absDir = resolveWithinCwd(cwd, module_dir);
      const target = join(absDir, "README.md");

      // current repo HEAD for the footer (and the next run's refresh check).
      let gitHead: string | null = null;
      try {
        gitHead = gitExec(["rev-parse", "HEAD"], { cwd, log: false });
      } catch {
        /* no git → footer records "unknown" and refresh always regenerates */
      }

      // incremental refresh: if the committed footer head is still current for
      // this module dir (empty diff), there is nothing to rewrite. The README
      // itself is excluded from the pathspec — its footer records the HEAD from
      // BEFORE it was committed, so the commit that landed it always postdates
      // the recorded head and would otherwise defeat the skip on every run.
      let existing: string | null = null;
      try {
        existing = readFileSync(target, "utf8");
      } catch {
        /* no README yet */
      }
      const priorHead = readFooterGitHead(existing);
      if (priorHead && gitHead) {
        try {
          const dirSpec = module_dir.replace(/\\/g, "/").replace(/\/+$/, "");
          const changed = gitExec(
            [
              "diff",
              "--name-only",
              `${priorHead}..HEAD`,
              "--",
              dirSpec,
              `:(exclude)${dirSpec}/README.md`,
            ],
            { cwd, log: false },
          );
          if (!changed.trim()) {
            log.info(
              `» terraform_module_docs: ${module_dir} unchanged since ${priorHead} — skipped`,
            );
            return toolSkip(
              "module_unchanged",
              `README is current: no change under ${module_dir} since the recorded git-head ${priorHead}`,
            );
          }
        } catch {
          /* unknown prior sha (rebase/shallow) → regenerate */
        }
      }

      const iface = collectModuleInterface(cwd, module_dir);
      // the refactor verdict comes from the RECORDED proof, never self-report:
      // a proof recorded this run wins; the proposed_unproven flag only applies
      // when no proof ran (the b.4 no-plan path); otherwise no refactor section.
      const equivalence = refactorProofForTree(scanSessionOf(ctx.toolState), cwd);
      const verdict: ModuleDocsVerdict | undefined = equivalence
        ? equivalence.equivalent
          ? "equivalence-proven"
          : "equivalence-failed"
        : proposed_unproven
          ? "proposed-unproven"
          : undefined;
      const refactor = verdict === undefined ? undefined : { moves: moves ?? [], verdict };

      const readme = buildModuleReadme({
        moduleDir: module_dir,
        iface,
        refactor,
        gitHead,
      });
      // the workspace is shell-writable: a README.md committed as a link must not be written through
      writeHarnessFile(target, readme, 0o644, cwd);
      log.info(
        `» terraform_module_docs: ${module_dir} — ${iface.variables.length} input(s), ${iface.outputs.length} output(s)` +
          (verdict ? `, verdict ${verdict}` : "") +
          ` → ${target}`,
      );
      return toolOk({
        output_path: target,
        inputs_documented: iface.variables.length,
        outputs_documented: iface.outputs.length,
        moves_documented: refactor?.moves.length ?? 0,
        ...(verdict ? { verdict } : {}),
      });
    }),
  });
}
