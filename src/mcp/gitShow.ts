import { $ } from "@infraweaver-io/sandbox/shell";

/** what `git show <ref>:<path>` prints when the path is not in that commit */
const MISSING_PATH = /does not exist in|exists on disk, but not in/;

/**
 * Read `path` as it is at `ref`, or `null` when the path is not in that commit
 * (added or deleted this run). Any other failure throws, so a gate that compares
 * two refs fails closed instead of reading an unreadable file as an empty one:
 * `$` ignores the `onError` callback's return value and yields the trimmed
 * stdout for an ordinary non-zero exit, which is "" here.
 */
export function gitShowOrNull(ref: string, path: string): string | null {
  const failures: { status: number; stderr: string }[] = [];
  const out = $("git", ["show", `${ref}:${path}`], {
    log: false,
    onError: (r) => {
      failures.push({ status: r.status, stderr: r.stderr });
    },
  });
  const failure = failures[0];
  if (!failure) return out;
  if (MISSING_PATH.test(failure.stderr)) return null;
  const detail = failure.stderr.trim().split("\n")[0] ?? "";
  throw new Error(
    `git show ${ref}:${path} failed (exit ${failure.status})${detail ? `: ${detail}` : ""}`,
  );
}
