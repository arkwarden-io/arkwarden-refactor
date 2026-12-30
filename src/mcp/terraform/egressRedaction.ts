import { readHclValues, SECRET_VALUE_PATTERNS } from "#app/mcp/guardrails/hclValues";
import type { Concern } from "#app/scan/index";
import { redactSecrets } from "#app/utils/redact";

/**
 * Repo-derived text leaves the run for Cloud (the report) and for the org-wide
 * proven-fix library other repositories read back. A finding's evidence and the
 * source line it flagged can hold the secret itself, so what is sent is first
 * scrubbed of secret-shaped substrings, and for a finding ABOUT a secret the
 * source line is not sent at all: a hard-coded `password = "…"` has no shape to
 * match, and the line is the secret. Any other finding's snippet can still hold
 * one (a checkov finding on an `aws_db_instance` quotes the block with its
 * `password = "…"`), so a quoted literal assigned to a credential-named key is
 * masked in every snippet, as are heredoc bodies and shell `NAME=value` assignments of
 * credential-named variables.
 */

const SECRET_RULE = /secret|password|credential|private[-_]?key/i;

/**
 * Checkov and trivy checks about a hard-coded credential whose id names none of that
 * (checkov's "secret-in-config" class, and trivy's secrets in EC2 user data).
 */
const SECRET_CHECKS = new Set([
  "CKV_AWS_41",
  "CKV_AWS_45",
  "CKV_AWS_46",
  "CKV_AWS_295",
  "CKV_AZURE_45",
  "CKV_AZURE_239",
  "CKV_BCW_1",
  "CKV_LIN_1",
  "CKV_OCI_1",
  "CKV_OPENSTACK_1",
  "CKV_PAN_1",
  "CKV_TC_13",
  "CKV2_AWS_36",
  "AVD-AWS-0036",
  "AWS-0036",
]);

/** The finding is about a credential in the source, so its source line is the credential. */
export function isSecretFinding(c: Pick<Concern, "source" | "rule_id">): boolean {
  if (c.source === "betterleaks" || SECRET_RULE.test(c.rule_id)) return true;
  const bare = c.rule_id.slice(c.rule_id.indexOf(":") + 1).toUpperCase();
  return SECRET_CHECKS.has(bare);
}

/** an identifier that names a credential: `password`, `db_pw`, `api_key`, `auth_header`, ... */
const CREDENTIAL_NAME = /pass|pwd?|secret|token|key|credential|auth/i;

/**
 * The start of an assignment whose value is a quoted literal: the WHOLE identifier
 * (one unbounded run, started only at its first character so each is read once),
 * then `=` or `:`. Whether it names a credential is tested on the captured name, so a
 * long name can neither make the match quadratic nor slip past a length cap.
 * `password = "x"`, `"api_key": "x"`, `TOKEN: 'x'`, `pw = "x"`.
 */
const QUOTED_ASSIGNMENT_HEAD = /(?<![\w-])([\w-]+)["']?\s*[=:]\s*(?=["'])/g;
const QUOTED_VALUE = /"(?:[^"\\\n]|\\.)*"|'[^'\n]*'/y;

/** a heredoc opened on a key (`password = <<-EOT`), through the end of that line. */
const HEREDOC_HEAD =
  /(?<![\w-])([\w-]+)["']?\s*[=:]\s*<<([-~])?[ \t]*(["']?)([A-Za-z_]\w*)\3[^\n]*\n/g;

/**
 * A shell assignment, as in `user_data` and provisioner scripts: `export DB_PASS=x`,
 * `TOKEN="x"`. No space around the `=`, which is what tells it from HCL
 * (`kms_key_id = aws_kms_key.a.arn` stays readable).
 */
const SHELL_ASSIGNMENT_HEAD = /(?<![\w-])([\w-]+)=(?=\S)/g;
const SHELL_VALUE = /"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^\s"';&|]+/y;

/**
 * Replace the value after every `head` match whose captured name is a credential's.
 * A match on any other name consumes only its head, so assignments inside its value
 * are still scanned.
 */
function maskValues(text: string, head: RegExp, value: RegExp, mask: string): string {
  let out = "";
  let from = 0;
  head.lastIndex = 0;
  for (let m = head.exec(text); m !== null; m = head.exec(text)) {
    if (!CREDENTIAL_NAME.test(m[1] ?? "")) continue;
    const start = m.index + m[0].length;
    value.lastIndex = start;
    const v = value.exec(text);
    if (!v) continue;
    out += text.slice(from, start) + mask;
    from = start + v[0].length;
    head.lastIndex = from;
  }
  return out + text.slice(from);
}

/** `text` with the body of every heredoc assigned to a credential-named key replaced by "***". */
function maskCredentialHeredocs(text: string): string {
  let out = "";
  let from = 0;
  HEREDOC_HEAD.lastIndex = 0;
  for (let m = HEREDOC_HEAD.exec(text); m !== null; m = HEREDOC_HEAD.exec(text)) {
    if (!CREDENTIAL_NAME.test(m[1] ?? "")) continue;
    const bodyStart = m.index + m[0].length;
    const indentedEnd = m[2] !== undefined; // `<<-` and `<<~` allow an indented terminator
    // the terminator line, or the end of the text when the snippet stops inside the heredoc
    let bodyEnd = text.length;
    for (let line = bodyStart; line < text.length; ) {
      let eol = text.indexOf("\n", line);
      if (eol === -1) eol = text.length;
      const raw = text.slice(line, eol).replace(/\r$/, "");
      if ((indentedEnd ? raw.trim() : raw) === m[4]) {
        bodyEnd = line;
        break;
      }
      line = eol + 1;
    }
    out += `${text.slice(from, bodyStart)}***\n`;
    from = bodyEnd;
    HEREDOC_HEAD.lastIndex = Math.max(bodyEnd, bodyStart);
  }
  return out + text.slice(from);
}

const NAME_ASSIGNMENT = /(?<![\w-])name["']?\s*[=:]\s*["']([^"'\n]*)["']/gi;
const SIBLING_VALUE = /((?<![\w-])value["']?\s*[=:]\s*)(?:"(?:[^"\\\n]|\\.)*"|'[^'\n]*')/gi;

/** a quoted string, skipped whole, or a brace that opens or closes a block */
const BLOCK_TOKEN = /"(?:[^"\\\n]|\\.)*"|[{}]/g;

/** Some `name` in `text` is a credential's, so a `value` beside it may be the credential. */
function namesCredential(text: string): boolean {
  return [...text.matchAll(NAME_ASSIGNMENT)].some((m) => CREDENTIAL_NAME.test(m[1] ?? ""));
}

/**
 * `text` with `value` replaced by "***" in each block whose own `name` is a credential's. A
 * block's own text leaves out the blocks nested in it; a snippet with no braces is one block.
 */
function maskSiblingValues(text: string): string {
  const parts: string[] = [];
  const blocks: number[][] = [];
  const open: number[][] = [[]];
  let from = 0;
  const cut = (end: number) => {
    (open.at(-1) as number[]).push(parts.push(text.slice(from, end)) - 1);
    from = end;
  };
  for (const m of text.matchAll(BLOCK_TOKEN)) {
    if (m[0] === "{") {
      cut(m.index + 1);
      open.push([]);
    } else if (m[0] === "}" && open.length > 1) {
      cut(m.index);
      blocks.push(open.pop() as number[]);
    }
  }
  cut(text.length);
  for (const own of [...blocks, ...open]) {
    if (!namesCredential(own.map((i) => parts[i]).join("\n"))) continue;
    for (const i of own) parts[i] = (parts[i] as string).replace(SIBLING_VALUE, '$1"***"');
  }
  return parts.join("");
}

/**
 * `text` with the value of every credential-named assignment replaced by "***":
 * quoted literals (at any depth: inside `jsonencode(...)`, `environment` maps),
 * heredoc bodies, and shell `NAME=value` inside strings and scripts. It errs
 * toward masking too much; a leaked credential is the failure that matters.
 */
function maskCredentialAssignments(text: string): string {
  const unheredoced = maskCredentialHeredocs(text);
  const quoted = maskValues(unheredoced, QUOTED_ASSIGNMENT_HEAD, QUOTED_VALUE, '"***"');
  // `name = "DB_PASSWORD"` with its value on the sibling `value` line
  return maskValues(maskSiblingValues(quoted), SHELL_ASSIGNMENT_HEAD, SHELL_VALUE, "***");
}

/** `text` with secret-shaped substrings masked; null/undefined stay as they are. */
export function redactEgress<T extends string | null | undefined>(text: T): T {
  return (typeof text === "string" ? redactSecrets(text) : text) as T;
}

/**
 * The native repeated-literal rule names only the locations. Evidence in its older wording quotes
 * the repeated string, which can be a password that has no shape to match.
 */
const isRepeatedLiteral = (c: Pick<Concern, "rule_id">) =>
  String(c.rule_id).endsWith(":repeated-literal");

/** A finding's evidence as it may leave the run. */
export function evidenceForEgress(c: Pick<Concern, "rule_id" | "evidence">): string {
  if (!isRepeatedLiteral(c) || c.evidence.startsWith("the same literal is written ")) {
    return redactEgress(c.evidence);
  }
  const masked = c.evidence.replace(/`"[\s\S]*"` is written/, '`"***"` is written');
  // a wording this does not know is not sent
  return masked === c.evidence ? "a string literal is repeated" : redactEgress(masked);
}

/** Findings as they may be written to an artefact that leaves the run (SARIF). */
export function concernsForEgress(concerns: Concern[]): Concern[] {
  // the SARIF builder masks secret shapes itself; only a quoted literal has none
  return concerns.map((c) => (isRepeatedLiteral(c) ? { ...c, evidence: evidenceForEgress(c) } : c));
}

/**
 * Text that leaves a tool for the model (a plan's human-readable output): secret-shaped
 * substrings masked and the value of every credential-named assignment replaced, since a
 * provider need not mark such a value sensitive. Errs toward masking too much.
 */
export function redactForModel(text: string): string {
  // a changed attribute reads `"old" -> "new"`: the mask took the old value, the new one follows it
  const masked = maskCredentialAssignments(text).replace(
    /"\*\*\*"\s*->\s*"(?:[^"\\\n]|\\.)*"/g,
    '"***" -> "***"',
  );
  return redactEgress(masked);
}

/**
 * A secret spelled across templates or functions, which no mask of the source text covers. Read
 * after masking, so what the masks already took out does not count.
 */
function spellsSecret(masked: string): boolean {
  const { values, gaveUpAt } = readHclValues(masked);
  return (
    gaveUpAt !== null ||
    values.some(
      (v) =>
        v.folded &&
        (SECRET_VALUE_PATTERNS.some(([, re]) => v.runs.some((run) => re.test(run))) ||
          (v.whole &&
            CREDENTIAL_NAME.test(v.key ?? "") &&
            !/^(?:\*\*\*)?$/.test(v.runs.join("").trim()))),
    )
  );
}

/** The flagged source line(s), dropped for a secret finding and scrubbed otherwise. */
export function snippetForEgress(
  c: Pick<Concern, "source" | "rule_id" | "code_snippet">,
): string | null | undefined {
  if (isSecretFinding(c) || isRepeatedLiteral(c)) return null;
  const snippet = c.code_snippet;
  if (typeof snippet !== "string") return snippet;
  const masked = maskCredentialAssignments(snippet);
  return spellsSecret(masked) ? null : redactEgress(masked);
}
