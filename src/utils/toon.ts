import { encode } from "@toon-format/toon";

/**
 * TOON encoding for infraweaver, hardened against a behaviour change in
 * `@toon-format/toon` 4.1.0.
 *
 * 4.1.0 made `encode` **throw** `TypeError` on any string value — or object
 * key — containing an unpaired surrogate. 2.x encoded such strings through
 * without complaint. Every payload we encode is attacker-influenced: PR and
 * issue titles/bodies and label names (`buildEventMetadata`), `git status`
 * output and remediation commands parsed from comments (`buildRuntimeContext`),
 * and every MCP tool result (`handleToolSuccess`), which carries third-party
 * scanner output and repository file content. A lone surrogate is trivially
 * reachable — GitHub's API returns JSON, and `JSON.parse('"\\ud800"')` yields
 * exactly that — so an unguarded `encode` lets a crafted PR title abort prompt
 * assembly and fail the run. Availability, not a guardrail bypass, but
 * attacker-triggered either way.
 *
 * The library's own `replacer` hook cannot fix this: the surrogate check runs
 * during input normalization, BEFORE the replacer is applied (verified against
 * 4.1.0 — a replacer is never invoked for a value that fails validation). The
 * input therefore has to be well-formed before `encode` sees it.
 *
 * `String.prototype.toWellFormed()` (ES2024) replaces each lone surrogate with
 * U+FFFD, which is the standard substitution and keeps the surrounding text
 * intact — strictly more faithful than dropping the field or the whole run.
 */

/**
 * Plain objects only — anything with a custom prototype is passed through
 * untouched so `toJSON` carriers (`Date`, class instances) keep the
 * serialization TOON already gives them. Every payload we hand to
 * {@link toonEncode} is a plain object or array of them, so this covers the
 * real inputs; a `toJSON` that itself returns an ill-formed string would still
 * throw, which is the correct place for it to surface.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively replaces lone surrogates in strings and object keys with U+FFFD.
 * Exported for the tests; prefer {@link toonEncode}.
 *
 * Rebuilt with `Object.fromEntries`, which defines own data properties rather
 * than assigning them — so a `__proto__` key in untrusted input cannot reach
 * the prototype setter.
 */
export function toWellFormedDeep<T>(value: T): T {
  if (typeof value === "string") return value.toWellFormed() as T;
  if (Array.isArray(value))
    return value.map((item) => toWellFormedDeep(item)) as T;
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key.toWellFormed(),
        toWellFormedDeep(item),
      ]),
    ) as T;
  }
  return value;
}

/**
 * `@toon-format/toon`'s `encode`, applied to well-formed input. Use this
 * everywhere instead of importing `encode` directly — `knip` and the import
 * guard keep the direct import to this module.
 */
export function toonEncode(
  input: unknown,
  options?: Parameters<typeof encode>[1],
): string {
  return encode(toWellFormedDeep(input), options);
}
