/**
 * Sink-independent secret redaction for log output.
 *
 * `core.setSecret()` only masks on the GitHub `actions` log sink. Every stdio MCP
 * server runs with `setLogSink("stderr")` (stdout is the JSON-RPC channel there) and
 * local dev prints to the console — neither is masked. So a stray `log.debug(env)`,
 * an error that stringifies a request, or any line that merely contains a bearer would
 * print it in cleartext on those sinks. This scrubs secret-shaped substrings from an
 * already-formatted log line BEFORE it reaches any sink, so redaction no longer depends
 * on which sink is active (it complements `core.setSecret`, it doesn't replace it).
 *
 * Two layers, applied in order:
 *  1. Registered literals — exact values handed to {@link registerSecret} (e.g. the
 *     minted managed-proxy token). Caught even when their shape is unusual.
 *  2. Shape patterns — known token formats (`tmnd_`/`tmpx_` org + proxy tokens, the
 *     GitHub `ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_` family + fine-grained PATs, Anthropic
 *     keys, AWS access-key ids, `Bearer …` headers) plus any JSON property whose NAME
 *     matches the sensitive-env patterns (reuses {@link isSensitiveEnvName}, so an
 *     `{"GITHUB_TOKEN":"…"}` env dump is masked by key even if the value shape is novel).
 */

import { TOKEN_PREFIX } from "#app/brand";
import { isSensitiveEnvName } from "#app/utils/secrets";

const REDACTED = "***";

// Literal secret values to scrub on sight — the sink-independent companion to
// core.setSecret, seeded by mint/auth code that already registers with @actions/core.
const registeredSecrets = new Set<string>();

/**
 * Register a literal secret value for sink-independent log redaction. Safe to call with
 * any string; values under 8 chars are ignored so we never scrub a common substring.
 * Complements `core.setSecret` (call both) — this one also masks on stderr/local sinks.
 */
export function registerSecret(value: string | undefined | null): void {
  if (typeof value === "string" && value.length >= 8) registeredSecrets.add(value);
}

/** Test-only: clear the literal registry between cases. */
export function _resetRegisteredSecrets(): void {
  registeredSecrets.clear();
}

// Token-shaped secrets: a recognizable scheme prefix (kept, so the line still reads)
// followed by secret material (masked). The trailing class spans the base64url/JWT
// alphabet so dotted `tmpx_` proxy tokens are consumed whole. Anthropic `sk-ant-` is
// included; the generic OpenAI `sk-` is deliberately NOT (too collision-prone with
// ordinary `sk-…` slugs, and this engine routes Anthropic/Bedrock anyway).
const TOKEN_SHAPES = new RegExp(
  `\\b(${TOKEN_PREFIX}|tmpx_|gh[pousr]_|github_pat_|sk-ant-)[A-Za-z0-9._-]{12,}`,
  "g",
);

// AWS access-key id (AKIA/ASIA + 16 upper-alnum) — a distinctive fixed shape.
const AWS_ACCESS_KEY = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;

// `Authorization: Bearer <token>` / bare `bearer <token>` — mask the credential, keep
// the scheme word. Catches JWTs and any bearer that the prefix patterns don't.
const BEARER = /\b(bearer\s+)[A-Za-z0-9._-]{8,}/gi;

// A JSON string property `"NAME":"VALUE"`; VALUE is masked only when NAME matches the
// sensitive-env patterns. Tolerates escaped quotes inside the value.
const JSON_STRING_PROP = /"([A-Za-z_][A-Za-z0-9_]*)"\s*:\s*"(?:[^"\\]|\\.)*"/g;

/**
 * Redact secret-shaped substrings from an already-formatted log line. Idempotent,
 * allocation-light on the common (no-secret) path, and never throws.
 */
export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;

  for (const secret of registeredSecrets) {
    if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  }

  out = out.replace(JSON_STRING_PROP, (full, key: string) =>
    isSensitiveEnvName(key) ? `"${key}":"${REDACTED}"` : full,
  );
  out = out.replace(BEARER, (_m, scheme: string) => `${scheme}${REDACTED}`);
  out = out.replace(TOKEN_SHAPES, (_m, scheme: string) => `${scheme}${REDACTED}`);
  out = out.replace(AWS_ACCESS_KEY, REDACTED);

  return out;
}
