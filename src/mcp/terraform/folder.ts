import { type } from "arktype";
import { run as runSubprocess } from "#app/mcp/terraform/subprocess";

/**
 * The fold engine, as the Action reaches it: `arkwarden-import fold`, which rewrites
 * three or more same-type resources of one file that differ only in literal
 * values into one `for_each` resource, keys = the old labels, with a `moved {}`
 * block per resource folded. The rewriting is deterministic and lives in the
 * engine; nothing here (and nothing the agent does) parses or edits the HCL.
 *
 * This file is the ONLY place that knows the command line and the shape of its
 * answer. A change to either is a change to this file alone, and the tool above
 * it (`terraform_fold_for_each`) is tested against an injected {@link Folder}.
 *
 * The contract (`arkwarden-import fold <dir> --json`):
 *   - `--dry-run`: write nothing, report what would be written.
 *   - `--only <addr,addr>`: fold only these groups, named by the `address` a dry
 *     run printed. Group names are worked out over the FULL set and the filter
 *     applied after, so an address means the same thing with or without it.
 *   - stdout is one JSON document, {@link FoldReport}; exit 0 even when nothing
 *     is foldable (`groups: []`); non-zero only for an error (unreadable dir,
 *     unparsable HCL), with the reason on stderr.
 */

const FoldGroup = type({
  /** where the folded resource is, `aws_sqs_queue.queues` */
  address: "string",
  type: "string",
  name: "string",
  /** file the folded resource is in, relative to the directory */
  file: "string",
  /** the labels the resources had: the keys of the `for_each` */
  keys: "string[]",
  /** what each key sets (the values that differ), in order */
  fields: "string[]",
});

const FoldMove = type({
  /** `aws_sqs_queue.a` */
  from: "string",
  /** `aws_sqs_queue.queues["a"]` */
  to: "string",
});

const FoldReport = type({
  groups: FoldGroup.array(),
  moves: FoldMove.array(),
  /** what stays as it is although it could be thought to fold, and why */
  notes: "string[]",
  /** the files the run changes (or, with --dry-run, would change) plus the ones it adds: `locals.tf`, `moves.tf`; relative to the directory */
  files: "string[]",
});

export type FoldGroup = typeof FoldGroup.infer;
export type FoldMove = typeof FoldMove.infer;
export type FoldReport = typeof FoldReport.infer;

export type FoldOutcome =
  | { ok: true; report: FoldReport }
  | { ok: false; code: "arkwarden_import_not_installed" | "fold_failed"; detail: string };

export interface FoldRequest {
  /** absolute directory */
  dir: string;
  /** write nothing, report only */
  dryRun: boolean;
  /** group addresses to fold; every group when absent */
  only?: readonly string[];
}

/** the seam the tool is tested through: the one place the binary is called. */
export type Folder = (request: FoldRequest) => FoldOutcome;

/** the command line for a request (exported so the contract is asserted in one place). */
export function foldArgs(request: FoldRequest): string[] {
  return [
    "fold",
    request.dir,
    "--json",
    ...(request.dryRun ? ["--dry-run"] : []),
    ...(request.only ? ["--only", request.only.join(",")] : []),
  ];
}

/** read the engine's answer; undefined when it is not the document the contract describes. */
export function parseFoldReport(stdout: string): FoldReport | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  const report = FoldReport(raw);
  return report instanceof type.errors ? undefined : report;
}

type Run = typeof runSubprocess;

/** the real {@link Folder}: `arkwarden-import fold` on PATH. */
export function arkwardenImportFolder(run: Run = runSubprocess): Folder {
  return (request) => {
    const r = run("arkwarden-import", foldArgs(request), request.dir);
    if (r.missing) {
      return {
        ok: false,
        code: "arkwarden_import_not_installed",
        detail: "arkwarden-import is not on PATH — install it in the workflow first",
      };
    }
    if (r.status !== 0) {
      const tail = (r.stderr || r.stdout).trim().split(/\r?\n/).slice(-6).join("\n");
      return {
        ok: false,
        code: "fold_failed",
        detail: `arkwarden-import fold exited ${r.status}${tail ? `:\n${tail}` : ""}`,
      };
    }
    const report = parseFoldReport(r.stdout);
    if (!report) {
      return {
        ok: false,
        code: "fold_failed",
        detail:
          "arkwarden-import fold printed something other than the JSON report this Action reads — " +
          "the installed arkwarden-import is probably older than its `fold` command",
      };
    }
    return { ok: true, report };
  };
}
