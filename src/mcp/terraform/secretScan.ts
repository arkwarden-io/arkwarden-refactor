/**
 * The secrets a pull request adds, found by betterleaks — opt-in, by naming
 * `betterleaks` in `tools_enabled`.
 *
 * WHAT IS SCANNED. Only the lines the PR's commits add (`git` mode over
 * `<merge base>..HEAD`), so every hit is introduced by the PR by construction.
 * A secret added and then deleted in a later commit is still reported: it
 * stays in the branch history, readable by anyone who can read the repository.
 *
 * NOTHING LEAVES THE RUNNER. betterleaks v2 can check a found credential
 * against its provider; that sends the secret over the network, so it is
 * switched off explicitly (flags and environment both), and the report is
 * written redacted, so the secret is never in a file, a log or a comment.
 *
 * v2 ONLY. v2 changed the command line and the report format. A v1 binary is
 * reported as not run rather than parsed wrongly.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { relativeToPrefix, scanPrefix, toPosixRepoPath } from "#app/mcp/terraform/gitScope";
import { isSecretReference } from "#app/mcp/terraform/hardcodedSecrets";
import { run, runAsync } from "#app/mcp/terraform/subprocess";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";

export interface SecretScan {
  ran: boolean;
  /** why it did not run */
  reason?: string;
  concerns: Concern[];
}

interface BetterleaksFinding {
  rule_id?: string;
  description?: string;
  confidence?: string;
  location?: { path?: string; start_line?: number };
  attributes?: Record<string, string>;
}

/** One line of a file as commit `sha` has it, or null when it cannot be read. */
type LineAt = (sha: string, path: string, line: number) => string | null;

/** `name = "…"` or `"name": '…',` and nothing else, not even a comment */
const ONE_ASSIGNMENT =
  /^\s*(?:"[\w.-]+"|'[\w.-]+'|[\w.-]+)\s*[=:]\s*(?:"([^"\\]*)"|'([^'\\]*)')\s*,?\s*$/;

/**
 * Whether a matched line only NAMES a secret store: it is one assignment whose
 * quoted value is an ARN, a GCP Secret Manager name, a Key Vault secret URI or
 * an SSM parameter path. betterleaks' generic rules match the shape of
 * `DB_PASSWORD = "arn:aws:secretsmanager:…"`, which is the remedy, not a leak.
 *
 * The report is redacted and does not say where on the line the match is, so
 * a line with anything else on it (a second value, an unquoted word, a
 * comment) is kept: the match may be that other thing, in any file type.
 */
function onlyNamesASecretStore(text: string): boolean {
  const m = ONE_ASSIGNMENT.exec(text.replace(/\r$/, ""));
  const value = m?.[1] ?? m?.[2];
  return value !== undefined && isSecretReference(value);
}

/**
 * Parse a betterleaks v2 JSON report into concerns, paths made relative to the
 * scan directory (`prefix` is its path in the repository), and whether the
 * scan completed: an incomplete one keeps the findings it made before it
 * stopped. Throws on a report that is not v2's.
 *
 * The report is redacted, so `lineAt` reads a match's line as the commit that
 * added it has it — not as HEAD has it, where the line may since say something
 * else — and a match that only names a secret store is dropped. A match whose
 * line cannot be read is kept.
 */
export function parseBetterleaksReport(
  json: string,
  prefix = "",
  lineAt?: LineAt,
): { concerns: Concern[]; complete: boolean } {
  const doc = JSON.parse(json) as unknown;
  if (Array.isArray(doc) || !doc || typeof doc !== "object" || !("findings" in doc)) {
    throw new Error("not a betterleaks v2 report — betterleaks v2 is required");
  }
  const { findings = [], scan } = doc as {
    findings?: BetterleaksFinding[];
    scan?: { state?: string };
  };
  const concerns: Concern[] = [];
  for (const f of findings) {
    const path = toPosixRepoPath(f.location?.path ?? "");
    const file = relativeToPrefix(path, prefix);
    if (file === null) continue;
    const rule = f.rule_id ?? "secret";
    const sha = f.attributes?.["git.sha"];
    const at = f.location?.start_line;
    const text = sha && at && lineAt ? lineAt(sha, path, at) : null;
    if (text !== null && onlyNamesASecretStore(text)) continue;
    const commit = sha?.slice(0, 7);
    concerns.push(
      buildConcern({
        source: "betterleaks",
        rule,
        file,
        line: f.location?.start_line ?? null,
        // a secret in the repository is exposed to everyone who can read it; a
        // match betterleaks itself rates low-confidence is reported, not gated
        severity: f.confidence === "low" ? "medium" : "critical",
        category: "security",
        evidence:
          `${f.description ?? rule}: a secret is added` +
          `${commit ? ` in commit ${commit}` : ""} (value redacted)`,
        remediation_hint:
          "Remove the secret from the change and from the branch history, and rotate it — " +
          "it is readable by everyone who can read the repository. Read it at run time from a " +
          "secret store or a sensitive variable instead.",
      }),
    );
  }
  return { concerns, complete: scan?.state === "complete" };
}

/** Scan the lines the commits after `mergeBase` add, from the scan directory `cwd`. */
export async function scanAddedSecrets(
  cwd: string,
  mergeBase: string,
  tmp: string,
): Promise<SecretScan> {
  const top = run("git", ["rev-parse", "--show-toplevel"], cwd).stdout.trim();
  const prefix = scanPrefix(cwd);
  if (!top) return { ran: false, reason: "not a git checkout", concerns: [] };
  const report = join(tmp, `betterleaks-${process.pid}.json`);
  try {
    const r = await runAsync(
      "betterleaks",
      [
        "git",
        top,
        `--log-opts=${mergeBase}..HEAD`,
        "--validate=false",
        "--analyze=false",
        "--redact",
        "--silent",
        "--exit-code=0",
        "-o",
        report,
      ],
      top,
      { BETTERLEAKS_VALIDATE: "false", BETTERLEAKS_ANALYZE: "false" },
    );
    if (r.missing) return { ran: false, reason: "betterleaks not installed", concerns: [] };
    // an incomplete scan exits 1 even with --exit-code=0, and still writes the
    // findings it made: keep those, and say the scan did not finish
    const why = (r.stderr || r.stdout).trim().split("\n").pop() ?? "";
    let parsed: ReturnType<typeof parseBetterleaksReport>;
    // one `git show` per blob, however many matches it holds
    const blobs = new Map<string, string[] | null>();
    const linesOf = (sha: string, path: string): string[] | null => {
      const key = `${sha}:${path}`;
      if (!blobs.has(key)) {
        const r = run("git", ["show", key], top);
        blobs.set(key, r.status === 0 ? r.stdout.split(/\r?\n/) : null);
      }
      return blobs.get(key) ?? null;
    };
    try {
      parsed = parseBetterleaksReport(
        readFileSync(report, "utf-8"),
        prefix,
        (sha, path, line) => linesOf(sha, path)?.[line - 1] ?? null,
      );
    } catch (error) {
      const reason = r.status !== 0 ? `betterleaks exited ${r.status}: ${why}` : `${error}`;
      return { ran: false, reason, concerns: [] };
    }
    if (!parsed.complete || r.status !== 0) {
      return { ran: false, reason: `the scan did not complete: ${why}`, concerns: parsed.concerns };
    }
    return { ran: true, concerns: parsed.concerns };
  } finally {
    rmSync(report, { force: true });
  }
}
