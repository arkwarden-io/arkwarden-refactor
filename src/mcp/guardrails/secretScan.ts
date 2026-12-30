import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { errorMessage } from "@arkwarden/core/errors";
import { resolveEnv } from "@arkwarden/core/secrets";
import {
  isIgnoredByTerraform,
  readTerraformDirs,
  type TerraformFile,
} from "#app/mcp/guardrails/gitTrees";
import {
  readHclDirectory,
  readHclModules,
  readHclValues,
  SECRET_VALUE_PATTERNS,
  VALUE_ATTRIBUTE,
} from "#app/mcp/guardrails/hclValues";
import {
  BINARIES,
  filesLoadedBy,
  localModuleCalls,
  MAX_MODULE_DEPTH,
} from "#app/mcp/guardrails/lifecycleGuard";
import { type GuardrailContext, isGuardedMode, runStartSha } from "#app/mcp/guardrails/paths";
import { isTfJsonPath, tfJsonToHcl } from "#app/mcp/terraform/jsonConfig";
import { VERIFICATION_STATUS_LABEL } from "#app/mcp/terraform/verification";
import { resolveToolSelection } from "#app/scan/index";
import { log } from "#app/utils/cli";
import { gitExec } from "#app/utils/gitExec";
import { type DiffLine, parseDiffLines } from "#app/utils/unifiedDiff";

// --- secrets-safe diff scan -------------------------------------------

export interface SecretHit {
  file: string;
  line: number;
  rule: string;
}

// An HCL / tfvars / JSON assignment of a STRING LITERAL to a secret-named attribute, e.g.
// `password = "hunter2"`, `administrator_login_password = "x"` or `"password": "x"`. The key may
// be bare or quoted (`=` for HCL, `:` for JSON and YAML). Whether the KEY names a secret is decided
// by isSecretKey (a suffix of the snake_case / camelCase words), not by this pattern, so a prefixed
// attribute such as `master_password` or `primary_access_key` is caught as well as a bare `password`.
// The captured value is filtered in code (see scanDiffForSecrets) to exclude placeholders, and a value
// with a Terraform template `${...}` is judged on its literal text only — references like `= var.x` /
// `= local.y` already fail the quoted-value match. Only a real inlined literal trips it.
const ASSIGNMENT = /(?<![\w-])["']?([A-Za-z_][\w-]*)["']?\s*[=:]\s*"([^"]*)"/g;

// A key names a secret when it ENDS in one of these words (after the `_wo` write-only marker is
// dropped). `password`/`secret`/`token` match as a plain suffix (`dbpassword`, `sas_token`); the
// `*_key` family needs a word boundary and a qualifier, because a bare `key` is ordinary (a backend
// state `key`, a tag key). `password_policy`, `password_wo_version`, `secret_name`, `kms_key_id`
// and `manage_master_user_password` (a boolean, not a string) end in something else and are not hit.
const SECRET_KEY_SUFFIX =
  /(?:password|passwd|passphrase|secret|token|apikey|(?:^|_)(?:access_key|secret_key|api_key|private_key|account_key|signing_key|shared_key|credentials?|connection_string|secret_string|secret_data))$/;

// `pass` and `pwd` are secret names only as a whole word (`pass`, `db_pass`, `DB_PWD`), never as the
// tail of another word (`bypass`, `compass`).
const SECRET_KEY_SHORT_SUFFIX = /(?:^|_)(?:pass|pwd)$/;

function keyWords(key: string): string {
  return (
    key
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      // one capital and a lookahead, not `[A-Z]+`, which backtracks over a long run of capitals
      .replace(/([A-Z])(?=[A-Z][a-z])/g, "$1_")
      .toLowerCase()
      .replace(/-/g, "_")
      .replace(/_wo$/, "")
  );
}

/**
 * True when an attribute name (HCL, JSON or tfvars; snake_case, kebab-case, camelCase or
 * PascalCase) names a secret: `password`, `master_password`, `administratorLoginPassword`,
 * `shared_access_key`, `AWS_SECRET_ACCESS_KEY`, `sas_token`, `client_secret`, `connection_string`,
 * `pass`, `db_pwd`.
 */
export function isSecretKey(key: string): boolean {
  const words = keyWords(key);
  return SECRET_KEY_SUFFIX.test(words) || SECRET_KEY_SHORT_SUFFIX.test(words);
}

// the names this scanner has refused since before `pass` / `pwd`: a hit on any other key is a newer
// shape, and a newer shape is not refused when the same line was already in the base
function isLegacySecretKey(key: string): boolean {
  return SECRET_KEY_SUFFIX.test(keyWords(key));
}

// `variable "db_password" {` (HCL), also the text git puts after a hunk header for such a block
const HCL_VARIABLE = /(?:^|\s)variable\s+"([^"]+)"\s*\{?/;
// `"db_password": {` (the .tf.json form); structural names are not variable names
const JSON_OBJECT_KEY = /"([^"]+)"\s*:\s*\{/g;
const JSON_STRUCTURAL = new Set([
  "variable",
  "validation",
  "default",
  "locals",
  "resource",
  "output",
  "provider",
  "data",
  "module",
  "terraform",
  "tags",
]);

// a credential in a URL: `scheme://user:password@host`. The password stops at `@`, `/` or space.
// Only the scheme's last character is matched: a whole `[A-Za-z0-9+.-]*` is retried from every
// position of a long line, which is quadratic.
const URL_CREDENTIALS = /[A-Za-z0-9+.-]:\/\/[^\s:@/"'$]+:([^\s@/"']+)@/g;

// a heredoc start (`<<EOT`, `<<-EOT`, `<<-"EOT"`) at the end of a line, and a secret assignment inside it
const HEREDOC_START = /<<-?\s*(["']?)([A-Za-z_]\w*)\1\s*$/;
// (matched on a right-trimmed line: a lazy value followed by `\s*$` is quadratic in a run of blanks)
const BODY_ASSIGNMENT =
  /^\s*(?:export\s+|ENV\s+|set\s+)?["']?([A-Za-z_][\w.-]*)["']?\s*[=:]\s*(\S[\s\S]*)$/;
const BODY_FLAG = /(?<![\w-])--?([A-Za-z][\w-]*)(?:=|\s+)("[^"]*"|'[^']*'|[^\s"'$-][^\s"']*)/g;

// a value that is nothing but Terraform templates: `${var.pw}`, `%{...}`, or several in a row
const WHOLE_TEMPLATE = /^(?:\$\{[^}]*\}|%\{[^}]*\})+$/;
// a value that is nothing but one shell reference: `$PW`, `${PW}`, `$(cmd)`
const WHOLE_SHELL_REFERENCE = /^\$(?:\{[^}]*\}|\([^)]*\)|[A-Za-z_]\w*)$/;

/** what is left of a value without its trailing `;` and `\` (a loop: `[;\\]+$` is quadratic) */
function withoutLineEnd(value: string): string {
  let end = value.length;
  while (value[end - 1] === ";" || value[end - 1] === "\\") end--;
  return value.slice(0, end);
}

/**
 * Not a secret: empty, `none`, `null`, a boolean, or unfilled (`<password>`, `{db_password}`, `*****`).
 * Brackets alone prove nothing: they must hold a short name, in one case, with a word that says so.
 */
function isPlaceholder(value: string): boolean {
  if (value === "" || /^(?:none|null|false|true|\*+)$/i.test(value)) return true;
  if (value.length > 48 || !/^(?:<.*>|\{.*\}|\[.*\])$/.test(value)) return false;
  const name = value.slice(1, -1);
  if (!/^(?:[a-z][a-z _.-]*|[A-Z][A-Z _.-]*)$/.test(name)) return false;
  return name.split(/[ _.-]+/).some((word) => PLACEHOLDER_WORD.test(word));
}

const PLACEHOLDER_WORD =
  /^(?:password|passwd|pass|pwd|secret|token|key|apikey|credentials?|your|my|me|set|change|changeme|replace|redacted|todo|value|placeholder|sensitive|hidden)$/i;

/** the literal text of a quoted value, with its `${...}` and `%{...}` templates cut out */
function literalParts(value: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    // `$${` and `%%{` are the escapes for literal text
    if ((c !== "$" && c !== "%") || value[i + 1] !== "{" || value[i - 1] === c) continue;
    parts.push(value.slice(start, i));
    let depth = 0;
    for (i++; i < value.length; i++) {
      if (value[i] === "{") depth++;
      else if (value[i] === "}" && --depth === 0) break;
    }
    start = i + 1;
  }
  parts.push(value.slice(start));
  return parts;
}

// a literal credential inside a connection string: `Password=hunter2;Server=${var.host}`
const CONNECTION_SECRET = /(?:password|pwd|secret|accountkey|accesskey)=[^;&\s]/i;

/**
 * Does the literal text beside a template look like part of a secret? Text such as `-token-name`
 * or `Server=db;Password=` names or frames a value; `S3cret-` is some of the value itself.
 */
function looksLikeSecretText(part: string): boolean {
  if (CONNECTION_SECRET.test(part)) return true;
  return part.split(/[-_./\\:;,=&?|@\s"']+/).some((word) => {
    if (word.length < 4) return false;
    if (/[!#$^*~]/.test(word)) return /[A-Za-z0-9]/.test(word);
    if (!/\d/.test(word) || !/[A-Za-z]/.test(word)) return false;
    return word.length >= 8 || (word.length >= 6 && /[a-z]/.test(word) && /[A-Z]/.test(word));
  });
}

/**
 * A literal, not a reference: empty, a boolean or null, an unfilled placeholder, or a value that
 * is wholly a template. A template next to literal text is not exempt, because the text is part of
 * the secret. `shell` is for a heredoc body or a shell assignment, where a whole `$VAR` or `$(cmd)`
 * reads the secret from elsewhere; in quoted HCL or JSON and in a URL a `$` is a plain character.
 */
function isLiteralSecretValue(raw: string, shell = false): boolean {
  let value = raw.trim().replace(/^["']/, "");
  const bare = withoutLineEnd(value);
  value = /["']$/.test(bare) ? bare.slice(0, -1) : bare;
  if (isPlaceholder(value)) return false;
  if (WHOLE_TEMPLATE.test(value)) return false;
  if (shell && WHOLE_SHELL_REFERENCE.test(value)) return false;
  return true;
}

// members of a secret variable's object `default` that name something rather than hold the secret
const NOT_SECRET_MEMBER =
  /^(?:user|username|user_name|name|host|port|type|description|region|engine)$/i;

const HCL_FILE = /\.(?:tf|tofu|tfvars|hcl)$|\.(?:tf|tofu|tfvars)\.json$/;

/** one hunk's new side: with the whole file as context, the file */
interface Segment {
  file: string;
  startLine: number;
  variable: string | null;
  lines: string[];
  added: Set<number>;
}

function newSides(lines: DiffLine[]): Segment[] {
  const out: Segment[] = [];
  let file = "(unknown)";
  let segment: Segment | null = null;
  for (const line of lines) {
    if (line.kind === "file") {
      file = line.path;
      segment = null;
    } else if (line.kind === "hunk") {
      const variable = HCL_VARIABLE.exec(line.raw.replace(/^@@[^@]*@@/, ""))?.[1] ?? null;
      segment = { file, startLine: line.header.newStart, variable, lines: [], added: new Set() };
      if (HCL_FILE.test(file)) out.push(segment);
    } else if (segment && (line.kind === "add" || line.kind === "context")) {
      segment.lines.push(line.text);
      if (line.kind === "add") segment.added.add(line.newLine);
    }
  }
  return out.filter((s) => s.added.size > 0);
}

/**
 * The same judgements on the values the HCL spells once its literals are folded, for what no single
 * line shows. Adds to `hits` only where the line scan did not already report the same thing.
 */
function scanHclValues(
  lines: DiffLine[],
  removedByFile: Map<string, Set<string>>,
  hits: SecretHit[],
): void {
  const rulesAt = new Map<string, Set<string>>();
  const at = (file: string, line: number) => {
    const key = `${line}:${file}`;
    const rules = rulesAt.get(key) ?? new Set<string>();
    rulesAt.set(key, rules);
    return rules;
  };
  for (const h of hits) at(h.file, h.line).add(h.rule);

  for (const segment of newSides(lines)) {
    const { file, startLine, variable, added } = segment;
    const json = file.endsWith(".json");
    const read = readHclValues(segment.lines.join("\n"), { startLine, variable, json });
    const removed = removedByFile.get(file);
    // the added lines, ascending, so a value's first one is found without walking its range
    const order = [...added].sort((a, b) => a - b);
    const firstAdded = (from: number) => {
      let low = 0;
      let high = order.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if ((order[mid] as number) < from) low = mid + 1;
        else high = mid;
      }
      return low;
    };
    const isNew = order.map(
      (n) => !removed?.has((segment.lines[n - startLine] ?? "").replace(/\s+/g, "")),
    );
    const newBefore = [0];
    for (const fresh of isNew) newBefore.push((newBefore.at(-1) as number) + (fresh ? 1 : 0));

    if (read.gaveUpAt !== null) {
      hits.push({ file, line: read.gaveUpAt, rule: "hcl-too-complex-to-scan" });
    }
    for (const value of read.values) {
      const from = firstAdded(value.line);
      const to = firstAdded(value.endLine + 1);
      const line = order[from];
      if (from >= to || line === undefined) continue;
      const alreadyThere = newBefore[to] === newBefore[from];
      const rules = at(file, line);
      const report = (rule: string) => {
        rules.add(rule);
        hits.push({ file, line, rule });
      };
      for (const [rule, re] of SECRET_VALUE_PATTERNS) {
        if (!rules.has(rule) && value.runs.some((run) => re.test(run))) report(rule);
      }
      if (rules.size > 0 || (value.key === null && !value.inDefault)) continue;
      const literal = value.whole
        ? !isPlaceholder((value.runs[0] ?? "").trim())
        : !alreadyThere && value.runs.some(looksLikeSecretText);
      if (!literal) continue;
      // as for one line: only a plain literal under a long-refused name counts when it was already there
      const counts =
        !alreadyThere || (!value.folded && value.key !== null && isLegacySecretKey(value.key));
      if (value.key !== null && isSecretKey(value.key) && counts) {
        report("hardcoded-secret-assignment");
      } else if (alreadyThere) {
        // the shapes below are newer: a line already in the base is not this run's doing
      } else if (
        value.key !== null &&
        VALUE_ATTRIBUTE.test(value.key) &&
        value.labels?.some(isSecretKey)
      ) {
        report("hardcoded-secret-assignment");
      } else if (
        value.inDefault &&
        value.variable !== null &&
        isSecretKey(value.variable) &&
        !(value.key !== null && NOT_SECRET_MEMBER.test(value.key))
      ) {
        report("hardcoded-secret-default");
      }
    }
  }
}

/**
 * Scan a unified `git diff` for inlined secrets on ADDED lines only. Tracks the
 * current file from `+++ b/<path>` headers and the new-side line number from
 * `@@` hunk headers, so each hit carries an accurate `file:line`. Pure — the
 * guardrail feeds it `git diff` output. Removed lines are ignored, and context lines are read only
 * for the block they open (a secret already in the base isn't this run's doing).
 *
 * HCL files are also read as tokens (see hclValues), so the same rules apply to a value spelled
 * across templates, `join()` / `format()` or a heredoc.
 *
 * Besides the key-named assignment, three shapes are refused: a literal `default` in a `variable`
 * whose name marks it secret, credentials in a URL, and a secret assigned inside a heredoc. These
 * newer shapes are skipped when the same line (ignoring whitespace) was removed from the same file
 * in this diff: a reformat is not a new secret. A hit never carries the value, only file:line and rule.
 */
export function scanDiffForSecrets(diff: string): SecretHit[] {
  const lines = parseDiffLines(diff);
  const squash = (text: string) => text.replace(/\s+/g, "");

  // pass 1: what each file lost, to tell a moved or re-indented line from a new one
  const removedByFile = new Map<string, Set<string>>();
  let removedFile = "(unknown)";
  for (const line of lines) {
    if (line.kind === "file") removedFile = line.path === "/dev/null" ? "(deleted)" : line.path;
    else if (line.kind === "remove") {
      const set = removedByFile.get(removedFile) ?? new Set<string>();
      set.add(squash(line.text));
      removedByFile.set(removedFile, set);
    }
  }

  const hits: SecretHit[] = [];
  let file = "(unknown)";
  let variableName: string | null = null;
  // whether the top-level block the line sits in is known; a `default` in an unknown one is judged
  // as if the variable were secret, because an unreadable context is not evidence it is harmless
  let blockKnown = false;
  let heredocEnd: string | null = null;
  for (const line of lines) {
    if (line.kind === "file") {
      file = line.path === "/dev/null" ? "(deleted)" : line.path;
      variableName = null;
      blockKnown = false;
      heredocEnd = null;
      continue;
    }
    if (line.kind === "hunk") {
      // git names the block a hunk starts in after the second `@@`; a heredoc body cannot be known
      const context = line.raw.replace(/^@@[^@]*@@/, "");
      variableName = HCL_VARIABLE.exec(context)?.[1] ?? null;
      blockKnown = context.trim() !== "";
      heredocEnd = null;
      continue;
    }
    if (line.kind !== "add" && line.kind !== "context") continue;
    const content = line.text;
    const isJson = file.endsWith(".json");

    // which block this line is in, for the `default` check; context lines carry the block header
    const hclVariable = HCL_VARIABLE.exec(content);
    if (hclVariable) variableName = hclVariable[1] ?? null;
    else if (!isJson && /^\}/.test(content)) variableName = null;
    if (/^[A-Za-z_}]/.test(content)) blockKnown = true;
    if (isJson) {
      for (const m of content.matchAll(JSON_OBJECT_KEY)) {
        if (m[1] && !JSON_STRUCTURAL.has(m[1])) variableName = m[1];
      }
    }
    // heredoc state: bodies are scanned only while inside one
    const inHeredoc = heredocEnd !== null;
    if (heredocEnd !== null && content.trim() === heredocEnd) heredocEnd = null;
    else if (heredocEnd === null && !/^\s*(?:#|\/\/)/.test(content)) {
      const start = HEREDOC_START.exec(content);
      if (start?.[2]) heredocEnd = start[2];
    }

    if (line.kind !== "add") continue;
    const removed = removedByFile.get(file);
    const alreadyThere = removed?.has(squash(content)) ?? false;
    const hit = (rule: string) => hits.push({ file, line: line.newLine, rule });

    for (const [rule, re] of SECRET_VALUE_PATTERNS) {
      if (re.test(content)) hit(rule);
    }
    // only a real inlined literal trips it: a placeholder does not, and a value with a `${...}`
    // template is judged on the literal text beside it, so `"${var.prefix}-token-name"` passes and
    // `"S3cret-${var.env}"` does not.
    for (const match of content.matchAll(ASSIGNMENT)) {
      const [whole, key, value] = match;
      if (!key || !value) continue;
      // the legend of our own evidence bundle: the status `pass`, not a password
      if (key === "pass" && value === VERIFICATION_STATUS_LABEL.pass) continue;
      // more than one part means a template was cut out: an escaped `$${` or `%%{` is literal text. Text
      // between `%{...}` directives is one of the values itself, so it is judged as a literal.
      const parts = literalParts(value);
      const templated = parts.length > 1;
      const branches = /(?<!%)%\{/.test(value);
      // the capture stops at the first quote, which can be one inside a template: the strings a
      // conditional there answers with (`"${var.prod ? "..." : ""}"`) are values too, not lookup keys
      const cut = value.lastIndexOf("${") > value.lastIndexOf("}");
      const rest = cut ? content.slice(match.index + whole.length - value.length - 1) : "";
      const nested = [...rest.matchAll(/[?:]\s?"([^"]*)"/g)].map((m) => m[1] ?? "");
      const literal = templated
        ? !alreadyThere &&
          (parts.some((part) =>
            branches ? !isPlaceholder(part.trim()) : looksLikeSecretText(part),
          ) ||
            nested.some(looksLikeSecretText))
        : !isPlaceholder(value.trim()) && (isLegacySecretKey(key) || !alreadyThere);
      if (literal && isSecretKey(key)) {
        hit("hardcoded-secret-assignment");
        break; // one hit per line, as before
      }
      // `default` in a variable that is named like a secret: the name is not on this line
      const unknownBlock = variableName === null && !blockKnown && /\.(?:tf|tofu)$/.test(file);
      if (
        key === "default" &&
        (unknownBlock || (variableName !== null && isSecretKey(variableName))) &&
        isLiteralSecretValue(value) &&
        !alreadyThere
      ) {
        hit("hardcoded-secret-default");
        break;
      }
    }
    if (alreadyThere) continue;
    // credentials inside a URL
    for (const m of content.matchAll(URL_CREDENTIALS)) {
      if (m[1] && isLiteralSecretValue(m[1])) {
        hit("credentials-in-url");
        break;
      }
    }
    // a secret assigned in a script or config text inside a heredoc
    // (`export KEY=value` counts anywhere: a script file has no heredoc around it)
    if ((inHeredoc && heredocEnd !== null) || /^\s*export\s/.test(content)) {
      const assignment = BODY_ASSIGNMENT.exec(content.trimEnd());
      let found =
        !!assignment?.[1] && isSecretKey(assignment[1]) && isBodyValue(assignment[2] ?? "");
      if (!found) {
        for (const m of content.matchAll(BODY_FLAG)) {
          if (m[1] && isSecretKey(m[1]) && isLiteralSecretValue(m[2] ?? "", true)) found = true;
        }
      }
      if (found) hit("hardcoded-secret-in-heredoc");
    }
  }
  scanHclValues(lines, removedByFile, hits);
  return hits;
}

/** Terraform directories by path, each with all its files */
type Dirs = ReadonlyMap<string, readonly TerraformFile[]>;

// rules that match only a fixed header, which every key of the kind shares
const HEADER_ONLY_RULES = new Set(["pem-private-key", "private-key-pem-block"]);

/** the text after a header, up to the next `-----`, through any holes; blanks do not count */
function bodyAfter(runs: string[], run: number, from: number): string {
  let body = "";
  for (let i = run; i < runs.length; i++) {
    const text = runs[i] as string;
    const start = i === run ? from : 0;
    const end = text.indexOf("-----", start);
    body += text.slice(start, end === -1 ? undefined : end);
    if (end !== -1) break;
  }
  return body.replace(/\s+/g, "");
}

/** which directories each directory's local `module` calls can lead to, under either binary */
function moduleCalls(dirs: Dirs) {
  const calls = new Map<string, Map<string, Set<string>>>();
  for (const [dir, files] of dirs) {
    const readable = files.flatMap(({ path, hcl }) => {
      if (isIgnoredByTerraform(path) || !/\.(?:tf|tofu)(?:\.json)?$/.test(path)) return [];
      const text = isTfJsonPath(path) ? tfJsonToHcl(hcl) : hcl;
      return text === null ? [] : [{ path, hcl: text }];
    });
    const own = new Map<string, Set<string>>();
    for (const binary of BINARIES) {
      for (const [name, target] of localModuleCalls(filesLoadedBy(readable, binary), dir)) {
        own.set(name, (own.get(name) ?? new Set()).add(target));
      }
    }
    if (own.size > 0) calls.set(dir, own);
  }
  return calls;
}

/** every secret the directories spell, told apart by directory and whole text */
function spelledSecrets(dirs: Dirs, follow: boolean) {
  const found = new Map<string, SecretHit>();
  const gaveUp: SecretHit[] = [];
  const asText = new Map(
    [...dirs].map(([dir, files]) => [dir, files.map((f) => ({ path: f.path, text: f.hcl }))]),
  );
  const reads = [...asText].flatMap(([dir, files]) =>
    readHclDirectory(files, { follow }).map((read) => ({ ...read, dir })),
  );
  const calls = follow ? moduleCalls(dirs) : new Map();
  if (calls.size > 0) reads.push(...readHclModules(asText, calls, MAX_MODULE_DEPTH));
  for (const { dir, path, values, gaveUpAt } of reads) {
    if (gaveUpAt !== null) {
      gaveUp.push({ file: path, line: gaveUpAt, rule: "hcl-too-complex-to-scan" });
    }
    for (const value of values) {
      for (const [rule, re] of SECRET_VALUE_PATTERNS) {
        for (const [i, run] of value.runs.entries()) {
          for (const match of run.matchAll(new RegExp(re.source, "g"))) {
            const body = HEADER_ONLY_RULES.has(rule)
              ? bodyAfter(value.runs, i, match.index + match[0].length)
              : "";
            const id = JSON.stringify([dir, match[0], body]);
            if (!found.has(id)) found.set(id, { file: path, line: value.line, rule });
          }
        }
      }
    }
  }
  return { found, gaveUp, calls };
}

/**
 * A secret split over `locals`, variable defaults or `.tfvars` values, or their attributes and
 * items, and put together by reference, in any files of one directory or through the arguments and
 * outputs of local module calls. Reported when a directory spells it after the change and did not
 * before; one written whole is left to `scanDiffForSecrets`. Only the secret shapes are judged: by name alone,
 * a value built from references (`"${var.env}-token"`) is too often no secret.
 */
export function scanReferencedSecrets(before: Dirs, after: Dirs): SecretHit[] {
  const { found, gaveUp, calls } = spelledSecrets(after, true);
  const old = spelledSecrets(before, true).found;
  const whole = spelledSecrets(after, false).found;
  // written whole in the directory, or in one that a module call joins it to: an argument or an
  // output carries it there
  const trees = new Map<string, Set<string>>();
  const tree = (dir: string) => {
    const known = trees.get(dir) ?? moduleTree([calls], dir);
    trees.set(dir, known);
    return known;
  };
  const writtenWhole = new Map<string, string[]>();
  for (const id of whole.keys()) {
    const [dir, ...secret] = JSON.parse(id) as [string, string, string];
    const key = JSON.stringify(secret);
    writtenWhole.set(key, [...(writtenWhole.get(key) ?? []), dir]);
  }
  const isCarried = (id: string) => {
    const [dir, ...secret] = JSON.parse(id) as [string, string, string];
    const at = writtenWhole.get(JSON.stringify(secret)) ?? [];
    return at.some((other) => tree(other).has(dir) || tree(dir).has(other));
  };
  const hits = [...found].filter(([id]) => !old.has(id) && !isCarried(id));
  return [...hits.map(([, hit]) => hit), ...gaveUp];
}

/**
 * The directories holding a file at `ref` that may declare a `module` call: native files that say
 * the word, and every JSON configuration, whose keys can be spelled with escapes.
 */
function dirsWithModules(ref: string): string[] {
  const json = gitExec(["ls-tree", "-r", "-z", "--name-only", "--full-tree", ref], { log: false })
    .split("\0")
    .filter((path) => path !== "" && isTfJsonPath(path));
  const native = gitExec(
    // `top`: from the repository root, wherever the process stands
    [
      "grep",
      "-z",
      "-l",
      "--full-name",
      "-w",
      "-F",
      "module",
      ref,
      "--",
      ":(top)*.tf",
      ":(top)*.tofu",
    ],
    {
      log: false,
      // status 1 is no match
      onError: ({ status }) => {
        if (status !== 1) throw new Error(`git grep failed with status ${status}`);
      },
    },
  )
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(ref.length + 1));
  return [...new Set([...native, ...json].map((path) => posix.dirname(path)))];
}

/** `dir` and the directories its module calls reach, under any of `graphs` */
function moduleTree(graphs: ReturnType<typeof moduleCalls>[], dir: string): Set<string> {
  const tree = new Set([dir]);
  let level = [dir];
  for (let depth = 0; depth < MAX_MODULE_DEPTH && level.length > 0; depth++) {
    const targets = level.flatMap((from) =>
      graphs.flatMap((calls) => [...(calls.get(from)?.values() ?? [])].flatMap((t) => [...t])),
    );
    level = [...new Set(targets)].filter((target) => !tree.has(target));
    for (const target of level) tree.add(target);
  }
  return tree;
}

/**
 * `scanReferencedSecrets` on the directories of the Terraform files changed since `base`, and on
 * every directory of a module tree that holds one: its callers, and what they call.
 */
function scanChangedDirs(base: string): SecretHit[] {
  const changed = gitExec(["diff", "--name-only", "--no-renames", "-z", base, "HEAD"], {
    log: false,
  })
    .split("\0")
    .filter((path) => /\.(?:tf|tofu|tfvars)(?:\.json)?$/.test(path));
  const dirs = new Set(changed.map((path) => posix.dirname(path)));
  if (dirs.size === 0) return [];
  const read = (ref: string, of: Iterable<string>) =>
    readTerraformDirs(ref, [...of], new Set(), {
      raw: true,
      includeIgnored: true,
      includeVariables: true,
    }).dirs;
  // the changed directories too, so that their calls are followed whatever the search finds
  const callers = new Set([...dirs, ...[base, "HEAD"].flatMap(dirsWithModules)]);
  const sides = [base, "HEAD"].map((ref) => ({ ref, files: read(ref, callers) }));
  const graphs = sides.map(({ files }) => moduleCalls(files));
  const touched = new Set(dirs);
  for (const caller of callers) {
    const tree = moduleTree(graphs, caller);
    if ([...tree].some((dir) => dirs.has(dir))) for (const dir of tree) touched.add(dir);
  }
  const rest = [...touched].filter((dir) => !callers.has(dir));
  const [before, after] = sides.map(
    ({ ref, files }) =>
      new Map([...[...files].filter(([dir]) => touched.has(dir)), ...read(ref, rest)]),
  );
  return scanReferencedSecrets(before as Dirs, after as Dirs);
}

// the right side of `KEY=value` or `key: value` in a heredoc: one token, or a quoted string
function isBodyValue(raw: string): boolean {
  const value = raw.trim();
  const quoted = /^(["']).*\1[;\\]*$/.test(value);
  if (!quoted && /\s/.test(withoutLineEnd(value))) return false;
  return isLiteralSecretValue(value, true);
}

/**
 * Parse a `gitleaks detect --report-format json` report (an array of finding
 * objects) into the shared `SecretHit` shape. Pure, so it's unit-testable
 * without the binary. `gitleaks:` prefixes the rule so a hit's engine is
 * obvious next to the built-in detectors. Tolerates an empty / non-array report.
 */
export function parseGitleaksReport(json: string): SecretHit[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const hits: SecretHit[] = [];
  for (const f of parsed as Array<Record<string, unknown>>) {
    const file = typeof f.File === "string" && f.File ? f.File : "(unknown)";
    const line = typeof f.StartLine === "number" ? f.StartLine : 0;
    const rule = typeof f.RuleID === "string" && f.RuleID ? f.RuleID : "secret";
    hits.push({ file, line, rule: `gitleaks:${rule}` });
  }
  return hits;
}

/**
 * Optional deeper secret scan via the external `gitleaks` binary, opt-in through
 * the `gitleaks` action input. Best-effort: returns `null` when gitleaks isn't
 * installed or can't run (the built-in scanner already provides the fail-closed
 * baseline, so an absent gitleaks degrades to "built-in only" rather than
 * failing the push). Scans the commits this run added (`<base>..HEAD`) and uses
 * `--exit-code 0` so a leak doesn't make the process exit non-zero — we read the
 * JSON report instead. Restricted env, so no secret leaks into the subprocess.
 */
const GITLEAKS_TIMEOUT_MS = 120_000;

/**
 * gitleaks loads a config in this order: `--config`, then `$GITLEAKS_CONFIG`, then
 * `$GITLEAKS_CONFIG_TOML`, then `.gitleaks.toml` in the scanned tree. That tree is the pull
 * request's, so its own config could allowlist the very secret it adds. The scan therefore
 * always passes `--config` (which wins over the rest) with the default ruleset and no
 * allowlist, and the two env variables are removed from its environment as well.
 * The same holds for the other two ways a tree can silence its own findings. Inline
 * `gitleaks:allow` comments are switched off (`--ignore-gitleaks-allow`). A committed
 * `.gitleaksignore` is read from the `--source` root whatever `--gitleaks-ignore-path` says
 * (checked on 8.30.1), so the scan's source is the repository's git directory, not the working
 * tree: it holds only history, never a file the pull request can commit. The ignore path and
 * the working directory are the engine's own config dir as well.
 * `useDefault` needs gitleaks v8.21 or newer, which has both flags; an older binary that
 * rejects one exits non-zero, which is reported below as a scan that did not run.
 */
const GITLEAKS_ENGINE_CONFIG =
  "# engine-owned: the checked-out tree's .gitleaks.toml is not read\n[extend]\nuseDefault = true\n";

function scanWithGitleaks(ctx: GuardrailContext, base: string): SecretHit[] | null {
  const reportPath = join(ctx.tmpdir, `gitleaks-report-${process.pid}.json`);
  // the git directory, resolved the way the diff gates resolve the repository
  let gitDir: string;
  try {
    gitDir = gitExec(["rev-parse", "--absolute-git-dir"], {
      log: false,
      ...(ctx.payload.cwd ? { cwd: ctx.payload.cwd } : {}),
    }).trim();
  } catch (error) {
    log.warning(
      `» gitleaks could not find the git directory (${errorMessage(error)}) — built-in secret scanner still enforced, gitleaks coverage NOT applied`,
    );
    return null;
  }
  if (!gitDir) {
    log.warning(
      "» gitleaks could not find the git directory — built-in secret scanner still enforced, gitleaks coverage NOT applied",
    );
    return null;
  }
  // made fresh for each scan, outside the scanned tree, and removed after it
  let configDir: string;
  let configPath: string;
  try {
    configDir = mkdtempSync(join(ctx.tmpdir, "gitleaks-config-"));
    configPath = join(configDir, "gitleaks.toml");
    writeFileSync(configPath, GITLEAKS_ENGINE_CONFIG, { mode: 0o600 });
  } catch (error) {
    log.warning(
      `» gitleaks config could not be written (${errorMessage(error)}) — built-in secret scanner still enforced, gitleaks coverage NOT applied`,
    );
    return null;
  }
  const env = resolveEnv("restricted") as NodeJS.ProcessEnv;
  delete env.GITLEAKS_CONFIG;
  delete env.GITLEAKS_CONFIG_TOML;
  const result = spawnSync(
    "gitleaks",
    [
      "detect",
      "--config",
      configPath,
      "--gitleaks-ignore-path",
      configDir,
      "--ignore-gitleaks-allow",
      "--source",
      gitDir,
      "--log-opts",
      // `--text`, as for the built-in diff: `.gitattributes` must not hide a file from the log
      `--text ${base}..HEAD`,
      "--report-format",
      "json",
      "--report-path",
      reportPath,
      "--exit-code",
      "0",
      "--no-banner",
      "--redact",
    ],
    {
      cwd: configDir,
      encoding: "utf-8",
      env,
      maxBuffer: 64 * 1024 * 1024,
      timeout: GITLEAKS_TIMEOUT_MS,
    },
  );
  try {
    rmSync(configDir, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
  if (result.error) {
    const missing = (result.error as NodeJS.ErrnoException).code === "ENOENT";
    log.warning(
      missing
        ? "» gitleaks requested but not installed — falling back to the built-in secret scanner only"
        : `» gitleaks could not run (${result.error.message}) — built-in secret scanner still enforced`,
    );
    return null;
  }
  // `--exit-code 0` means a finished scan exits 0 whether or not it found anything: any other
  // status (a bad config, git refusing the repository, a kill on the timeout) is a run that
  // did not scan, and its missing report is not a clean result
  if (result.status !== 0) {
    log.warning(
      `» gitleaks exited ${result.status ?? `on signal ${result.signal ?? "unknown"}`} without scanning (an unsupported flag means gitleaks older than v8.21) — built-in secret scanner still enforced, gitleaks coverage NOT applied`,
    );
    return null;
  }
  try {
    const report = readFileSync(reportPath, "utf8");
    return parseGitleaksReport(report);
  } catch {
    log.warning(
      "» gitleaks wrote no report, so it did not scan — built-in secret scanner still enforced, gitleaks coverage NOT applied",
    );
    return null;
  } finally {
    try {
      rmSync(reportPath, { force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
}

/**
 * Block a push whose diff (since run start) inlines a secret. Reuses the same
 * run-start baseline as the path guardrail. No-op outside a guarded mode. Fails
 * closed on a missing baseline. The diff is read with `$` (restricted env), so
 * no secret leaks into the subprocess.
 *
 * The built-in detectors always run (the deterministic, fail-closed baseline).
 * When the operator opts in via the `gitleaks` input, gitleaks ALSO runs for
 * deeper coverage and its hits are merged — but its absence never weakens the
 * baseline (see scanWithGitleaks).
 */
export function assertNoSecretsInDiff(ctx: GuardrailContext): void {
  if (!isGuardedMode(ctx)) return;
  const base = runStartSha(ctx);
  if (!base) {
    throw new Error(
      "push blocked (secret-scan guardrail): could not establish the run-start commit to scan the diff for inlined secrets. " +
        "Ensure the run started from a clean checkout.",
    );
  }
  // `--text`: a committed `.gitattributes` (`-diff`, `binary`) otherwise hides every line of a file.
  // The whole file as context, so a heredoc or a block opened far above a change is still seen.
  // A diff past the output cap (a huge binary) throws, which blocks the push.
  const patch = (from: string, to: string) =>
    scanDiffForSecrets(
      gitExec(["diff", "--text", "--no-color", "--unified=100000", from, to], { log: false }),
    );
  const hits: SecretHit[] = [];
  const add = (found: SecretHit[]) => {
    // a file the line scan already gave up on is not listed twice
    for (const hit of found) {
      if (!hits.some((h) => h.file === hit.file && h.rule === hit.rule && h.line === hit.line)) {
        hits.push(hit);
      }
    }
  };
  add(patch(base, "HEAD"));
  add(scanChangedDirs(base));
  // the push sends every commit, so each one's own patch is judged too: a literal that a later
  // commit removes is still in the history. One patch at a time, so that a later removal does
  // not mark the earlier addition as already in the repository.
  const commits = gitExec(["rev-list", `${base}..HEAD`], { log: false })
    .split("\n")
    .filter(Boolean);
  // a single commit is the net diff above
  if (commits.length > 1) {
    for (const commit of commits) add(patch(`${commit}^1`, commit));
  }

  // optional deeper engine — merged on top of the built-in baseline. Opted in
  // via the `gitleaks` input OR by naming "gitleaks" in the unified tools_enabled
  // list; an explicit `-gitleaks` there turns it back off.
  const gitleaksEnabled = resolveToolSelection(ctx.payload).enabled("gitleaks");
  let gitleaksScanned = false;
  if (gitleaksEnabled) {
    const gitleaksHits = scanWithGitleaks(ctx, base);
    if (gitleaksHits) {
      gitleaksScanned = true;
      hits.push(...gitleaksHits);
    }
  }

  if (hits.length > 0) {
    throw new Error(
      `push blocked (secret-scan guardrail): the change appears to inline ${hits.length} secret(s) — a fix must reference a variable/secret store, never paste a literal. ` +
        `Remove or parameterise these and re-push. Rewrite the commit that added each one (amend ` +
        `or reset it): a new commit that removes it leaves it in the history that is pushed.\n` +
        hits.map((h) => `  - ${h.file}:${h.line} (${h.rule})`).join("\n"),
    );
  }
  log.info(
    `» secret-scan guardrail ok (no inlined secrets in the diff${gitleaksScanned ? ", built-in + gitleaks" : ""})`,
  );
}
