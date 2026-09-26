import { COMMITTED_STATE_FILE, NATIVE_SOURCE } from "#app/mcp/terraform/nativeRules";
import { run } from "#app/mcp/terraform/subprocess";
import { buildConcern, type Concern, type CoverageGap } from "#app/mcp/terraform/types";

/**
 * Terraform state files committed to the repository.
 *
 * WHY THIS IS A RULE AND NOT A LINT. A `.tfstate` under version control is a
 * plaintext record of every attribute Terraform has ever read back from the
 * provider: resource ids, endpoints, generated passwords, private keys, and the
 * value of any argument whose write-only counterpart was not used (which is the
 * `secret-persisted-to-state` rule, one level up — that one says the value
 * reaches state, this one says the state reaches git). No upstream scanner
 * reports it: trivy and checkov parse configuration, not state, and a secret
 * scanner that fires on the contents describes the leak without naming the
 * mechanism.
 *
 * WHY `git ls-files` AND NOT A FILESYSTEM WALK. The question is not "is a state
 * file on disk" — a developer running the CLI after a local `terraform apply`
 * has one, legitimately, and reporting it would be a false positive on the
 * machine where the product is least welcome to cry wolf. The question is "is a
 * state file IN THE REPOSITORY", and git answers exactly that in one call. It
 * also sidesteps the walk bounds entirely: no depth limit, no walk cap, no
 * truncation to report.
 *
 * WHAT IS NEVER DONE. The file is not opened. Its size is not read, its
 * contents are not parsed, and nothing from it reaches a finding, a log or the
 * evidence bundle. The path alone carries the finding, because the path alone
 * is what a reader must act on — and reading a file whose whole problem is that
 * it may hold credentials, in order to say so, would be the same mistake one
 * layer down.
 */

/**
 * Tracked-file globs. `.tfstate` covers `terraform.tfstate` and every
 * `<workspace>.tfstate`, including those under `terraform.tfstate.d/`;
 * `.tfstate.backup` is the copy Terraform writes before each state write, which
 * leaks exactly as much and is committed by the same accident.
 * `.tfstate.<unix-time>.backup` is the one the `terraform state` subcommands
 * (`mv`, `rm`, `replace-provider`, …) write beside the state they change — the
 * same contents again, under a name the plain `.backup` glob does not reach.
 *
 * Deliberately NOT here: `.terraform/` (tool-managed, and a committed one is a
 * vendoring problem the dialect and module rules already speak to) and
 * `*.tfplan` (a plan file is a different artefact with a different argument).
 */
const STATE_FILE_PATHSPECS = ["*.tfstate", "*.tfstate.backup", "*.tfstate.*.backup"] as const;

/** Cap on how many paths one finding set may carry. A repo that has committed
 *  hundreds of state files has one problem, not hundreds, and a cap keeps a
 *  pathological tree from flooding the report. */
export const MAX_STATE_FILE_FINDINGS = 25;

export type StateFileScan =
  | { ok: true; paths: string[]; capped: number }
  | { ok: false; reason: string };

/**
 * List state files tracked by git under `cwd`.
 *
 * Two outcomes, and the split is deliberately lopsided:
 *
 *  - git listed the tracked files → `ok`, whether or not any were state files.
 *    Plus the one narrow case git states unambiguously: `rev-parse` SUCCEEDING
 *    and answering `false`, meaning a repository exists and we are in its `.git`
 *    directory rather than its work tree.
 *  - everything else → `ok: false`, a coverage gap. Git absent, a directory
 *    that is not a repository, a dubious-ownership refusal in a container job, a
 *    corrupt index: none of these can be told apart by exit status, and only
 *    localised prose separates them. Guessing "clean" on any of them would
 *    report `committed-state-file` as CONFORMING in a signed report for a check
 *    that never ran, which is the one error this pack exists to refuse.
 */
export function findCommittedStateFiles(cwd: string): StateFileScan {
  // `--` terminates option parsing, so a pathspec can never be read as a flag.
  const result = run("git", ["ls-files", "-z", "--", ...STATE_FILE_PATHSPECS], cwd);
  if (result.status !== 0) {
    // Classify only on failure, so the ordinary path stays one subprocess — and
    // classify on EXIT STATUS, never on stderr prose: git localises its
    // messages, so a branch that reads English would take a different path
    // under a different locale.
    //
    // FAILS SAFE. Only one outcome is treated as vacuously clean: `rev-parse`
    // SUCCEEDING and answering `false`, which is git itself saying "there is a
    // repository here and you are not in its work tree". Every other failure —
    // git absent, a dubious-ownership refusal in a container job, a corrupt
    // index, a directory that is not a repository at all — is a coverage gap,
    // because none of them can be told apart by exit status and the wrong guess
    // reports `committed-state-file` as CONFORMING in a signed report when the
    // check never ran. A gap on a non-repository scan is the price; claiming a
    // clean bill of health for a check that did not happen is not.
    const gitPresent = run("git", ["--version"], cwd).status === 0;
    if (!gitPresent) {
      return { ok: false, reason: "git is not available to list tracked files" };
    }
    const inWorkTree = run("git", ["rev-parse", "--is-inside-work-tree"], cwd);
    if (inWorkTree.status === 0 && inWorkTree.stdout.trim() === "false") {
      return { ok: true, paths: [], capped: 0 };
    }
    const detail = result.stderr.trim().split("\n")[0] ?? "git ls-files failed";
    return { ok: false, reason: `could not list tracked files (${detail})` };
  }
  // -z: NUL-separated, so a path containing a newline cannot split into two.
  const all = result.stdout
    .split("\0")
    .map((p) => p.trim().replace(/\\/g, "/"))
    .filter(Boolean)
    .sort();
  const paths = all.slice(0, MAX_STATE_FILE_FINDINGS);
  return { ok: true, paths, capped: all.length - paths.length };
}

/**
 * The rule's scanner: one concern per committed state file.
 *
 * `line: null` on purpose — the finding is about the file existing in the
 * repository, and pointing at line 1 would invite a reader to look inside it.
 */
export function scanCommittedStateFiles(cwd: string): {
  concerns: Concern[];
  gaps?: CoverageGap[];
} {
  const scan = findCommittedStateFiles(cwd);
  if (!scan.ok) {
    return {
      concerns: [],
      gaps: [
        {
          check: `${NATIVE_SOURCE}:${COMMITTED_STATE_FILE}`,
          reason: `${scan.reason} — whether a Terraform state file is committed was not established`,
        },
      ],
    };
  }

  // the cap is a presentation limit, not a blind spot: every file WAS listed and
  // the rule ran over all of them. A coverage gap would count the rule as
  // inconclusive, so the unlisted remainder is stated on the findings instead.
  const cappedNote =
    scan.capped > 0
      ? ` (${scan.capped} further committed state file(s) are not listed individually — ` +
        `cap ${MAX_STATE_FILE_FINDINGS}.)`
      : "";
  const concerns = scan.paths.map((file) =>
    buildConcern({
      source: NATIVE_SOURCE,
      rule: COMMITTED_STATE_FILE,
      file,
      line: null,
      severity: "high",
      category: "security",
      evidence:
        `\`${file}\` is a Terraform state file tracked by git. State is stored in plaintext and ` +
        `records every attribute Terraform read back from the provider — resource ids, endpoints, ` +
        `generated passwords and private keys among them — so committing it puts that credential ` +
        `material in the history of every clone and fork. Remove it from tracking (\`git rm --cached\`), ` +
        `add it to \`.gitignore\`, move the state to a remote backend, and treat anything it recorded ` +
        `as disclosed: rotate it.${cappedNote}`,
      remediation_hint:
        "move state to a remote backend, untrack the file, and rotate every credential it recorded",
    }),
  );

  return { concerns };
}
