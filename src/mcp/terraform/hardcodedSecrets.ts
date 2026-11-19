/**
 * A credential written into the configuration as a string literal, by the
 * name of the argument that holds it.
 *
 * WHY BY NAME. The secret scanners look at the VALUE — a known key format, or a
 * string with enough entropy — so a hand-made password (`"cg-flagshop-Pr0d!…"`)
 * slips past all of them. Terraform says more than a text scanner can see: the
 * value sits in an argument, a map key or a variable whose name says what it
 * holds. A literal in `password`, `client_secret` or a Lambda environment
 * variable called `auth` is in the repository whatever it looks like.
 *
 * WHAT IS READ. Every `name = "…"` line inside a `resource`, `data`,
 * `provider`, `module` or `locals` block, at any depth, so
 * `environment { variables = { auth = "…" } }` and `jsonencode({ … })` objects
 * are reached, as are blocks and objects written on one line; the value a
 * secret store resource writes (`secret_string`, `secret_data`, a Key Vault
 * secret's `value`, …) whatever its name; the `backend` and `cloud` blocks of a
 * `terraform` block; the `default` of a `variable` whose name is a secret's; and
 * every assignment in a `.tfvars` file (`"key": "string"` pairs in a `.tfvars.json` one), which is where a value kept out of the
 * `.tf` source usually lands instead. Not read: comments, heredoc bodies, a
 * name/value pair split across two keys (`[{ name = "PASSWORD", value = "…" }]`),
 * and a value that starts on a later line than its name.
 *
 * WHAT IS NOT A FINDING. A reference, a function call, an interpolation or a
 * template directive, an empty string, `true` / `false` / `null`, a number, or
 * a placeholder made only of `*` / `x` / `<…>`. Nor is a literal that only POINTS
 * at a secret — an ARN, a GCP `projects/…/secrets/…` name, a Key Vault secret
 * URI or an SSM parameter path — since that is the fix, not the fault — nor a
 * `credentials` value that names a `.json` key file. Neither
 * is an argument whose name only mentions a secret (`password_length`,
 * `secret_name`, `token_validity_units`, `creation_token`): the last word of the
 * name decides, and a name that is `secret` and nothing else names a Secret
 * Manager secret (`secret_key_ref { secret = "db-password" }`), not its value.
 *
 * Arguments the provider can take write-only (`aws_db_instance.password`) may
 * also be reported by `secret-persisted-to-state`, which says something else:
 * that the value reaches state. This one says it is in git.
 */

import { isStringLiteral, skipNonCode } from "#app/mcp/terraform/hcl";
import { HARDCODED_SECRET_ARGUMENT, NATIVE_SOURCE } from "#app/mcp/terraform/nativeRules";
import type { SourceFile } from "#app/mcp/terraform/tree";
import { buildConcern, type Concern } from "#app/mcp/terraform/types";

/** a name's last word, alone, says it holds a secret. */
const SECRET_WORDS = new Set([
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "secret",
  "token",
  "auth",
  "apikey",
  "credential",
  "credentials",
]);
/** `<word>_key` names that hold a secret (`api_key`, `secret_key`, …). */
const SECRET_KEY_PREFIXES = new Set([
  "api",
  "secret",
  "private",
  "signing",
  "access",
  "account",
  "client",
  "shared",
  "preshared",
  "master",
]);
/** `<word>_token` names that are identifiers, not credentials. */
const NOT_SECRET_TOKENS = new Set(["creation", "idempotency", "client", "request", "continuation"]);

function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** True when an argument, map key or variable called `name` holds a secret. */
export function isSecretName(name: string): boolean {
  const w = words(name);
  const last = w.at(-1);
  const prev = w.at(-2);
  if (last === undefined) return false;
  if (last === "key") return prev !== undefined && SECRET_KEY_PREFIXES.has(prev);
  if (last === "token" && prev !== undefined && NOT_SECRET_TOKENS.has(prev)) return false;
  if (last === "string") return prev === "connection";
  // `secret` alone is the NAME of a Secret Manager secret (`secret_key_ref { secret = … }`)
  if (last === "secret" && w.length === 1) return false;
  return SECRET_WORDS.has(last);
}

/** The argument of a resource that writes a secret's value into a secret store, by resource type. */
const SECRET_STORE_VALUES: Readonly<Record<string, string>> = {
  aws_secretsmanager_secret_version: "secret_string",
  google_secret_manager_secret_version: "secret_data",
  azurerm_key_vault_secret: "value",
  github_actions_secret: "plaintext_value",
  github_dependabot_secret: "plaintext_value",
};

/** True when `name` in `holder` holds a secret: by its name, or as a secret store's value. */
function holdsSecret(holder: string, name: string): boolean {
  const type = /^resource\s+"([^"]+)"/.exec(holder)?.[1];
  return isSecretName(name) || (type !== undefined && SECRET_STORE_VALUES[type] === name);
}

/** A literal that says it is not a real value: empty, masked, or `<…>`. */
function isPlaceholder(inner: string): boolean {
  return (
    inner.trim() === "" ||
    /^[*xX.]+$/.test(inner) ||
    /^<[^>]*>$/.test(inner) ||
    /^(?:true|false|null)$/.test(inner) ||
    /^-?\d+(?:\.\d+)?$/.test(inner) ||
    // a template directive is computed, like an interpolation: `"%{ if … }…%{ endif }"`
    inner.includes("%{") ||
    // the dummy credentials offline plans and LocalStack are given (`secret_key = "test"`,
    // `"example-secret"`) — but only when that is the whole value: a lowercase tail at
    // most, so `"Test-Pr0dDbPassw0rd!"` is a password that happens to start with a word
    isDummy(inner) ||
    // a token's lifetime unit: `token_validity_units { access_token = "hours" }`
    /^(?:seconds|minutes|hours|days)$/.test(inner)
  );
}

function isDummy(inner: string): boolean {
  const m = /^(?:test|mock|fake|dummy|fixture|example|placeholder|sample)([_-].*)?$/i.exec(inner);
  return m !== null && (m[1] === undefined || /^[_-][a-z0-9_-]*$/.test(m[1]));
}

/**
 * A literal that names where a secret is kept rather than holding it: a Secrets
 * Manager / SSM ARN, a GCP Secret Manager resource name, a Key Vault secret URI,
 * or an SSM parameter path. Passing one of these is the remedy this rule asks for.
 */
export function isSecretReference(inner: string): boolean {
  return (
    inner.startsWith("arn:") ||
    /^projects\/[^/]+\/secrets\//.test(inner) ||
    /^https:\/\/[\w-]+\.vault\.azure\.net\/secrets\//i.test(inner) ||
    isSsmParameterPath(inner)
  );
}

/**
 * An SSM parameter path has two or more segments (`/prod/db/password`). A value
 * of one segment (`/Pr0d-Db!`) is a password that starts with a slash, and 40
 * base64 characters is an AWS secret access key, which can start with `/` and
 * contain more of them.
 */
function isSsmParameterPath(inner: string): boolean {
  return /^(?:\/[\w.-]+){2,}$/.test(inner) && !/^[A-Za-z0-9/+]{40}$/.test(inner);
}

/** A `credentials` argument may name the key file rather than hold it (`credentials = "sa.json"`). */
function isKeyFilePath(name: string, inner: string): boolean {
  return /^credentials?$/.test(words(name).at(-1) ?? "") && /^[^\s{}]+\.json$/i.test(inner);
}

export interface HardcodedSecret {
  /** the argument, map key or variable name. */
  name: string;
  /** what holds it: `resource "aws_lambda_function" "x"`, `variable "db_password"`, … */
  holder: string;
  line: number;
}

/** a top-level block header, `resource "aws_db_instance" "db" {`, and whatever follows its `{` */
const HEADER = /^(resource|data|provider|module|locals|variable|output|terraform)\b([^{]*)\{(.*)$/;
/** `name = value`, the name bare or quoted (`"spring.datasource.password" = …`) */
const ASSIGNMENT = /^\s*(?:"([^"\\]+)"|([A-Za-z_][\w-]*))\s*=(?!=)\s*(.*)$/;
const HEREDOC = /<<-?([A-Za-z_]\w*)\s*$/;
/** a `key = "string"` pair inside a one-line object */
const INLINE_PAIR = /(?:"([^"\\]+)"|\b([A-Za-z_][\w-]*))\s*=(?!=)\s*("(?:[^"\\]|\\.)*")/g;

/** True when `raw`, comments already blanked, is a string literal followed by nothing but closers: `"x"`, `"x",`, `"x" } }`. */
function literalValue(name: string, raw: string): boolean {
  const value = raw.trim();
  const span = value.startsWith('"') ? skipNonCode(value, 0) : null;
  if (!span || !/^[\s,})\]]*$/.test(value.slice(span.end + 1))) return false;
  const literal = value.slice(0, span.end + 1);
  if (!isStringLiteral(literal)) return false;
  const inner = literal.slice(1, -1);
  if (isPlaceholder(inner) || isSecretReference(inner) || isKeyFilePath(name, inner)) return false;
  // an `auth` setting's mode, not its credential: `iam_auth = "DISABLED"`, `auth = "NONE"`
  return !(words(name).at(-1) === "auth" && /^[A-Z]+(?:_[A-Z]+)*$/.test(inner));
}

/** the name a `variable "…"` holder declares. */
function variableName(holder: string): string {
  return /^variable\s+"?([\w-]+)"?/.exec(holder)?.[1] ?? "";
}

/** True when `line` leaves a block comment open past its end (`foo = 1 /* …`). */
function opensBlockComment(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    const span = skipNonCode(line, i);
    if (!span) continue;
    if (line.startsWith("/*", i) && !line.includes("*/", i + 2)) return true;
    i = span.end;
  }
  return false;
}

/** `line` with its comments blanked to spaces; strings and heredoc openers kept, length unchanged. */
function codeOnly(line: string): string {
  let out = "";
  for (let i = 0; i < line.length; i++) {
    const span = skipNonCode(line, i);
    if (!span) {
      out += line[i];
      continue;
    }
    const piece = line.slice(i, span.end + 1);
    out += line[i] === "#" || line[i] === "/" ? " ".repeat(piece.length) : piece;
    i = span.end;
  }
  return out;
}

/** How far `text` moves the brace depth, strings and comments aside. */
function braceDelta(text: string): number {
  let delta = 0;
  for (let i = 0; i < text.length; i++) {
    const span = skipNonCode(text, i);
    if (span) {
      i = span.end;
      continue;
    }
    if (text[i] === "{") delta++;
    else if (text[i] === "}") delta--;
  }
  return delta;
}

/** a `terraform` block's `backend "<type>" {` or `cloud {`, where its credentials sit, and what follows the `{` */
const CREDENTIALS_BLOCK = /(?:^|[\s{])(backend\s+"[^"]*"|cloud)\s*\{(.*)$/;

/** True when the text after a header's `{` also closes that block. */
function closesOnLine(rest: string): boolean {
  let depth = 1;
  for (let i = 0; i < rest.length; i++) {
    const span = skipNonCode(rest, i);
    if (span) {
      i = span.end;
      continue;
    }
    if (rest[i] === "{") depth++;
    else if (rest[i] === "}" && --depth === 0) return true;
  }
  return false;
}

/**
 * Every secret-named literal in one file. Pure.
 *
 * One pass over the lines rather than a block parse: every assignment line is
 * the same question whatever block it sits in, and the native pack's block
 * parser is shared by every scanner and budgeted (see nativeScan.perf.test).
 */
export function findHardcodedSecrets(hcl: string): HardcodedSecret[] {
  return findInLines(hcl, null);
}

/** a `"key": "string"` pair in JSON */
const JSON_PAIR = /"([^"\\]+)"\s*:\s*("(?:[^"\\]|\\.)*")/g;

/**
 * Every secret-named literal in a `.tfvars` or `.tfvars.json` file. A var-file
 * is nothing but assignments, so every one is read, at any depth, under the
 * file's own name; in JSON, every `"key": "string"` pair.
 */
export function findTfvarsSecrets(text: string, path: string): HardcodedSecret[] {
  const holder = `tfvars input ${path}`;
  if (!path.endsWith(".json")) return findInLines(text, holder);
  return text
    .split("\n")
    .flatMap((line, i) =>
      [...line.matchAll(JSON_PAIR)]
        .filter(
          ([, key, value]) =>
            isSecretName(key as string) && literalValue(key as string, value as string),
        )
        .map(([, key]) => ({ name: key as string, holder, line: i + 1 })),
    );
}

/** `fileHolder` set: the whole file is one holder (a tfvars file), with no blocks. */
function findInLines(hcl: string, fileHolder: string | null): HardcodedSecret[] {
  const out: HardcodedSecret[] = [];
  let holder: string | null = fileHolder;
  let heredoc: string | null = null;
  let inComment = false;
  // inside `terraform`: the brace depth, and the `backend`/`cloud` block being read
  let terraformDepth = 0;
  let credentials: { depth: number; holder: string } | null = null;
  /** `name = value`: the value itself, or the pairs of a one-line object in it */
  const readAssignment = (name: string, value: string, at: string, line: number) => {
    if (holdsSecret(at, name) && literalValue(name, value)) {
      out.push({ name, holder: at, line });
      return;
    }
    readPairs(value, at, line);
  };
  /** every `key = "…"` pair in a one-line object: `{ "DB_PASSWORD" = "…" }` */
  const readPairs = (text: string, at: string, line: number) => {
    for (const pair of text.matchAll(INLINE_PAIR)) {
      const key = (pair[1] ?? pair[2]) as string;
      if (isSecretName(key) && literalValue(key, pair[3] as string)) {
        out.push({ name: key, holder: at, line });
      }
    }
  };
  /** the block a line opens with `backend "<type>" {` or `cloud {` inside `terraform`, at `depth` */
  const openCredentials = (text: string, depth: number, line: number) => {
    const opened = CREDENTIALS_BLOCK.exec(text);
    if (!opened) return null;
    const holder = `terraform ${(opened[1] as string).replace(/\s+/, " ")}`;
    readPairs(opened[2] as string, holder, line);
    return { depth, holder };
  };
  const lines = hcl.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] as string).replace(/\r$/, "");
    if (heredoc !== null) {
      if (line.trim() === heredoc) heredoc = null;
      continue;
    }
    if (inComment) {
      if (line.includes("*/")) inComment = false;
      continue;
    }
    const trimmed = line.trimStart();
    if (trimmed.startsWith("/*")) {
      inComment = !trimmed.includes("*/");
      continue;
    }
    if (trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
    // a comment opened mid-line hides the lines after it; this line's code still counts
    if (opensBlockComment(line)) inComment = true;
    // every read below is of the code alone: a comment's `<<EOF` or `password = "…"` is not code
    const code = codeOnly(line);
    const header = fileHolder === null ? HEADER.exec(code) : null;
    if (header) {
      holder = `${header[1]}${(header[2] as string).trimEnd() ? ` ${(header[2] as string).trim()}` : ""}`;
      // a block written on one line, `resource "a" "b" { password = "…" }`, carries its body
      const rest = header[3] as string;
      const opens = HEREDOC.exec(rest);
      if (opens) heredoc = opens[1] as string;
      if (holder === "terraform") {
        // only its `backend` and `cloud` blocks hold credentials
        terraformDepth = 1 + braceDelta(rest);
        credentials = openCredentials(rest, 1, i + 1);
      } else if (!holder.startsWith("output ")) {
        for (const pair of rest.matchAll(INLINE_PAIR)) {
          const key = (pair[1] ?? pair[2]) as string;
          const isVariable = holder.startsWith("variable ");
          if (isVariable && key !== "default") continue;
          const name = isVariable ? variableName(holder) : key;
          if (holdsSecret(holder, name) && literalValue(name, pair[3] as string)) {
            out.push({ name, holder, line: i + 1 });
          }
        }
      }
      if (closesOnLine(rest)) holder = null;
      continue;
    }
    if (fileHolder === null && line.startsWith("}")) {
      holder = null;
      continue;
    }
    const opens = HEREDOC.exec(code);
    if (opens) heredoc = opens[1] as string;
    if (holder === null || opens) continue;
    if (holder === "terraform") {
      const depth = terraformDepth;
      terraformDepth += braceDelta(code);
      if (credentials === null) credentials = openCredentials(code, depth, i + 1);
      else {
        const m = ASSIGNMENT.exec(code);
        if (m) readAssignment((m[1] ?? m[2]) as string, m[3] as string, credentials.holder, i + 1);
      }
      if (credentials !== null && terraformDepth <= credentials.depth) credentials = null;
      continue;
    }
    const m = ASSIGNMENT.exec(code);
    if (!m) {
      // a nested block written on one line, `nested { auth_token = "…" }`, carries its body
      if (!holder.startsWith("variable ") && !holder.startsWith("output ")) {
        readPairs(code, holder, i + 1);
      }
      continue;
    }
    const name = (m[1] ?? m[2]) as string;
    const value = m[3] as string;
    if (holder.startsWith("variable ")) {
      // a variable's literal is its default, and the variable's name says what it holds
      const variable = variableName(holder);
      if (name === "default" && isSecretName(variable) && literalValue(variable, value)) {
        out.push({ name: variable, holder, line: i + 1 });
      }
      continue;
    }
    if (holder.startsWith("output ")) continue;
    readAssignment(name, value, holder, i + 1);
  }
  return out;
}

/**
 * Scan an already-read tree into native concerns. Pure; no I/O of its own.
 * `tfvarsFiles` are the `.tfvars` inputs, read as assignments rather than blocks.
 */
export function scanHardcodedSecrets(
  files: readonly SourceFile[],
  tfvarsFiles: readonly SourceFile[] = [],
): Concern[] {
  const concerns: Concern[] = [];
  const hits = [
    ...files.map((f) => ({ path: f.path, found: findHardcodedSecrets(f.hcl) })),
    ...tfvarsFiles.map((f) => ({ path: f.path, found: findTfvarsSecrets(f.hcl, f.path) })),
  ];
  for (const { path, found } of hits) {
    for (const hit of found) {
      concerns.push(
        buildConcern({
          source: NATIVE_SOURCE,
          rule: HARDCODED_SECRET_ARGUMENT,
          file: path,
          line: hit.line,
          // a credential in the repository is readable by everyone who can read
          // it, and stays in the history after it is edited out
          severity: "high",
          category: "security",
          evidence:
            `\`${hit.name}\` in \`${hit.holder}\` is a string literal, so the credential it holds is ` +
            "committed to the repository (value not quoted here)",
          remediation_hint:
            "Rotate the credential first — it stays in the branch history after the line is changed. " +
            "Then pass it in at run time: a `sensitive` variable with no default, or a read from a " +
            "secret store (AWS Secrets Manager, Azure Key Vault, GCP Secret Manager).",
        }),
      );
    }
  }
  return concerns;
}
