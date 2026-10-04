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
 * are reached; and the `default` of a `variable` whose name is a secret's. Not
 * read: comments, heredoc bodies, a name/value pair split across two keys
 * (`[{ name = "PASSWORD", value = "…" }]`), and a value that starts on a later
 * line than its name.
 *
 * WHAT IS NOT A FINDING. A reference, a function call, an interpolation, an
 * empty string, or a placeholder made only of `*` / `x` / `<…>`. Neither is an
 * argument whose name only mentions a secret (`password_length`, `secret_name`,
 * `token_validity_units`, `creation_token`): the last word of the name decides.
 *
 * Arguments the provider can take write-only (`aws_db_instance.password`) may
 * also be reported by `secret-persisted-to-state`, which says something else:
 * that the value reaches state. This one says it is in git.
 */

import { isStringLiteral, stripTrailingComment } from "#app/mcp/terraform/hcl";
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
const SECRET_KEY_PREFIXES = new Set(["api", "secret", "private", "signing"]);
/** `<word>_token` names that are identifiers, not credentials. */
const NOT_SECRET_TOKENS = new Set(["creation", "idempotency", "client", "request", "continuation"]);

function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[_-]+/)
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
  return SECRET_WORDS.has(last);
}

/** A literal that says it is not a real value: empty, masked, or `<…>`. */
function isPlaceholder(inner: string): boolean {
  return (
    inner.trim() === "" ||
    /^[*xX.]+$/.test(inner) ||
    /^<[^>]*>$/.test(inner) ||
    // the dummy credentials offline plans and LocalStack are given (`secret_key = "test"`)
    /^(?:test|mock|fake|dummy|fixture|example|placeholder|sample)(?:[_-].*)?$/i.test(inner) ||
    // a token's lifetime unit: `token_validity_units { access_token = "hours" }`
    /^(?:seconds|minutes|hours|days)$/.test(inner)
  );
}

export interface HardcodedSecret {
  /** the argument, map key or variable name. */
  name: string;
  /** what holds it: `resource "aws_lambda_function" "x"`, `variable "db_password"`, … */
  holder: string;
  line: number;
}

/** a top-level block header: `resource "aws_db_instance" "db" {`, `locals {` */
const HEADER = /^(resource|data|provider|module|locals|variable|output|terraform)\b([^{]*)\{\s*$/;
/** `name = value`, the name bare or quoted */
const ASSIGNMENT = /^\s*(?:"([A-Za-z_][\w-]*)"|([A-Za-z_][\w-]*))\s*=(?!=)\s*(.*)$/;
const HEREDOC = /<<-?([A-Za-z_]\w*)\s*$/;
/** a `key = "string"` pair inside a one-line object */
const INLINE_PAIR = /(?:"([A-Za-z_][\w-]*)"|\b([A-Za-z_][\w-]*))\s*=(?!=)\s*("(?:[^"\\]|\\.)*")/g;

function literalValue(raw: string): boolean {
  const value = stripTrailingComment(raw).replace(/,$/, "").trim();
  return isStringLiteral(value) && !isPlaceholder(value.slice(1, -1));
}

/**
 * Every secret-named literal in one file. Pure.
 *
 * One pass over the lines rather than a block parse: every assignment line is
 * the same question whatever block it sits in, and the native pack's block
 * parser is shared by every scanner and budgeted (see nativeScan.perf.test).
 */
export function findHardcodedSecrets(hcl: string): HardcodedSecret[] {
  const out: HardcodedSecret[] = [];
  let holder: string | null = null;
  let heredoc: string | null = null;
  let inComment = false;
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
    const header = HEADER.exec(line);
    if (header) {
      holder = `${header[1]}${(header[2] as string).trimEnd() ? ` ${(header[2] as string).trim()}` : ""}`;
      continue;
    }
    if (line.startsWith("}")) {
      holder = null;
      continue;
    }
    const opens = HEREDOC.exec(line);
    if (opens) heredoc = opens[1] as string;
    if (holder === null || opens) continue;
    const m = ASSIGNMENT.exec(line);
    if (!m) continue;
    const name = (m[1] ?? m[2]) as string;
    const value = m[3] as string;
    if (holder.startsWith("variable ")) {
      // a variable's literal is its default, and the variable's name says what it holds
      const variable = /^variable\s+"?([\w-]+)"?/.exec(holder)?.[1] ?? "";
      if (name === "default" && isSecretName(variable) && literalValue(value)) {
        out.push({ name: variable, holder, line: i + 1 });
      }
      continue;
    }
    if (holder.startsWith("output ") || holder.startsWith("terraform")) continue;
    if (isSecretName(name) && literalValue(value)) {
      out.push({ name, holder, line: i + 1 });
      continue;
    }
    // an object written on one line holds its own pairs: `{ "DB_PASSWORD" = "…" }`
    for (const pair of value.matchAll(INLINE_PAIR)) {
      const key = (pair[1] ?? pair[2]) as string;
      if (isSecretName(key) && literalValue(pair[3] as string)) {
        out.push({ name: key, holder, line: i + 1 });
      }
    }
  }
  return out;
}

/** Scan an already-read tree into native concerns. Pure; no I/O of its own. */
export function scanHardcodedSecrets(files: readonly SourceFile[]): Concern[] {
  const concerns: Concern[] = [];
  for (const { path, hcl } of files) {
    for (const hit of findHardcodedSecrets(hcl)) {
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
