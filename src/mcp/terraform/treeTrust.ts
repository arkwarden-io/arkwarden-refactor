import { log } from "#app/utils/cli";
import { type TriggererInput, triggererBelowWriteReason } from "#app/utils/config/triggerTrust";

/**
 * Whether the checked-out Terraform may be executed.
 *
 * `terraform init`, `validate`, `plan` and `show` are plugin loaders: `validate`
 * starts every provider binary the tree's `required_providers` names, and `plan`
 * evaluates `data "external"`, which runs any program. On a tree an outsider
 * wrote (a fork's pull request) that is code execution as the runner user, with
 * the job's environment one `/proc/<pid>/environ` read away. So when the tree is
 * untrusted only the static scanners read it, and the tools that would execute
 * it report "not run" — never a pass.
 *
 * Process-wide on purpose: one run is one process, the scanners take only a
 * directory, and a tree that was untrusted once stays untrusted (a later
 * `checkout_pr` of a same-repo PR does not scrub what a fork left on disk).
 */
let untrustedReason: string | undefined;

/** Record that this run's tree came from somewhere that must not be executed. */
export function markTreeUntrusted(reason: string): void {
  if (untrustedReason !== undefined) return;
  untrustedReason = reason;
  log.warning(
    `» ${reason} — terraform init/validate/plan will not run on it; static scanners only`,
  );
}

/**
 * The local entry points (`arkwarden-refactor assess`, `arkwarden-refactor mcp`) are pointed at a
 * directory by a person or by an IDE agent, and cannot tell their own checkout
 * from a third party's clone or a PR branch. Outside CI there is no sandbox, so
 * `init`/`validate`/`plan` and the tree's own scanner config would run as that
 * user with their home and (for `plan`) their ambient cloud credentials. So the
 * local surfaces treat the tree as untrusted until the operator says otherwise
 * with `--trust-tree`.
 */
export function applyLocalTreeTrust(params: { trustTree: boolean; surface: string }): void {
  if (params.trustTree) return;
  markTreeUntrusted(
    `${params.surface} was not given --trust-tree, so the tree may be someone else's code; ` +
      "pass --trust-tree to run terraform init/validate/plan and the tree's own scanner config",
  );
}

/** Why the tree must not be executed, or undefined when it may be. */
export function untrustedTreeReason(): string | undefined {
  return untrustedReason;
}

/** test seam — forget the trust decision. */
export function resetTreeTrust(): void {
  untrustedReason = undefined;
}

/**
 * The reason a run's own event makes its tree untrusted, if it does: a pull
 * request from another repository, or a trigger from someone with no write
 * relationship to the repository (see `triggererBelowWriteReason`). Pure.
 */
export function untrustedEventReason(
  input: TriggererInput & {
    pullRequest?: { fork: boolean; number: number } | undefined;
  },
): string | undefined {
  if (input.pullRequest?.fork) {
    return `pull request #${input.pullRequest.number} comes from a fork`;
  }
  return triggererBelowWriteReason(input);
}

/**
 * Terraform subcommands that never load a provider or evaluate configuration:
 * formatting is a pure parse, and the version probe reads no tree at all. Every
 * other subcommand is refused on an untrusted tree — an allow-list, so a
 * subcommand added later is refused until someone decides it is safe.
 */
const STATIC_SUBCOMMANDS = new Set(["fmt", "version", "-version", "-help", "--help"]);

/** True when `args` (a terraform/tofu argv) would execute the tree's providers or data sources. */
export function executesTree(args: readonly string[]): boolean {
  const sub = args.find((a) => !a.startsWith("-")) ?? args[0];
  return sub === undefined || !STATIC_SUBCOMMANDS.has(sub);
}

/**
 * The sentence every "not run" outcome carries, so a reader of the job log, the
 * tool result or the summary sees the same words and cannot take absence for success.
 */
export function notRunReason(what: string, why = untrustedReason): string {
  return `not run: ${what} executes provider plugins from the checked-out code, which is untrusted (${
    why ?? "unknown origin"
  }). Only static scanners ran; this is neither a pass nor a failure.`;
}
