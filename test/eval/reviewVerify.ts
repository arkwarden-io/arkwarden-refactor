/**
 * Independent re-check of the suggestions a review badged "Proven by re-scan".
 *
 * Deliberately NOT the prover's code path: no worktree, no scan delta, no gate
 * configuration. Each proven suggestion is applied to a fresh copy of the case's
 * head, the raw scanner toolchain runs before and after, and the claim is judged
 * on the simplest reading of it — the cited rule no longer fires on the lines the
 * suggestion replaced, and no (rule, file) pair appears that was not there before.
 * A proof this rejects is a prover bug the eval must surface, not average away.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runScanners } from "#app/mcp/terraform/scanners";
import type { Concern } from "#app/mcp/terraform/types";
import type { PostedComment } from "./reviewScoring.ts";

type Scan = (cwd: string) => Promise<Concern[]>;

const rawScan: Scan = async (cwd) => (await runScanners(cwd)).flatMap((o) => o.concerns);

const SUGGESTION = /```suggestion\r?\n([\s\S]*?)\r?\n```/;
const RULE = /\*\*Scanner:\*\* `([^`]+)`/;

export interface ProvenFailure {
  comment: number;
  reason: string;
}

export async function verifyProvenSuggestions(
  headDir: string,
  comments: PostedComment[],
  scan: Scan = rawScan,
): Promise<ProvenFailure[]> {
  const failures: ProvenFailure[] = [];
  const proven = comments.flatMap((c, i) =>
    c.body.includes("Proven by re-scan") ? [{ c, i }] : [],
  );
  if (proven.length === 0) return failures;
  // scanned from a copy: `terraform init` writes providers into the tree it
  // runs in, and the head is a committed case.
  const pristine = mkdtempSync(join(tmpdir(), "iw-review-verify-"));
  let before: Concern[];
  try {
    cpSync(headDir, pristine, { recursive: true });
    before = await scan(pristine);
  } finally {
    rmSync(pristine, { recursive: true, force: true });
  }
  for (const { c, i } of proven) {
    const text = SUGGESTION.exec(c.body)?.[1];
    const rule = RULE.exec(c.body)?.[1];
    if (text === undefined || !rule) {
      failures.push({
        comment: i,
        reason: "badged proven but carries no suggestion or no scanner rule",
      });
      continue;
    }
    const dir = mkdtempSync(join(tmpdir(), "iw-review-verify-"));
    try {
      cpSync(headDir, dir, { recursive: true });
      const file = join(dir, c.path);
      const lines = readFileSync(file, "utf-8").split(/\r?\n/);
      const from = c.start_line ?? c.line;
      lines.splice(from - 1, c.line - from + 1, ...text.split(/\r?\n/));
      writeFileSync(file, lines.join("\n"));
      const after = await scan(dir);
      const replacedTo = from + text.split(/\r?\n/).length - 1;
      const stillFires = after.some(
        (x) =>
          x.rule_id === rule &&
          x.location.file === c.path &&
          x.location.line !== null &&
          x.location.line >= from &&
          x.location.line <= replacedTo,
      );
      const had = new Set(before.map((x) => `${x.rule_id}|${x.location.file}`));
      const added = after.filter((x) => !had.has(`${x.rule_id}|${x.location.file}`));
      if (stillFires)
        failures.push({ comment: i, reason: `${rule} still fires on the replaced lines` });
      else if (added.length > 0) {
        failures.push({
          comment: i,
          reason: `new finding after applying it: ${added[0]?.rule_id} in ${added[0]?.location.file}`,
        });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return failures;
}
