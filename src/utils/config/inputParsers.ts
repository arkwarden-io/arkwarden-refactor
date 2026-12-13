/**
 * The readers every action input (and its `.arkwarden.yml` fallback) goes
 * through: a word from a fixed set, a boolean, a comma- or newline-separated
 * list. Shared by the scan settings ([[scanConfig]]) and the rest of the run's
 * payload ([[payload]]), so an input reads the same wherever it is parsed.
 */

/**
 * Read an input that takes one of a fixed set of words. Unset or blank is unset (the
 * consumer's default applies); a value outside the set fails the run. A typo used to be
 * dropped and the default applied without a word, so a threshold or scope an operator
 * believed was in force was not.
 */
export function parseEnumInput<T extends string>(
  name: string,
  raw: string | undefined,
  allowed: ReadonlySet<string> | readonly T[],
): T | undefined {
  const v = raw?.trim().toLowerCase();
  if (!v) return undefined;
  const set: ReadonlySet<string> =
    allowed instanceof Set ? allowed : new Set(allowed as readonly T[]);
  if (set.has(v)) return v as T;
  throw new Error(
    `invalid ${name}: "${raw?.trim()}" is not one of ${[...set].join(", ")}. Fix or remove the input — ` +
      "a value that cannot be read would otherwise be dropped and the default applied without notice.",
  );
}

/** parse a comma- or newline-separated glob list (allowed_paths /
 * protected_paths); undefined when unset or empty after trimming. Newlines are
 * accepted so a YAML block scalar in the workflow — and a list in
 * `.arkwarden.yml` (joined with newlines) — parse the same as a comma list. */
export function parseGlobList(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const globs = raw
    .split(/[\n,]/)
    .map((g) => g.trim())
    .filter(Boolean);
  return globs.length > 0 ? globs : undefined;
}

/** parse a boolean action input: true/1/yes/on and false/0/no/off, any case, trimmed; unset
 * or empty is false. Anything else fails the run: a typo like "ture" must not switch an
 * opt-in scanner or gate off (or an opt-in capability on) without a word. */
export function parseBooleanInput(name: string, raw: string | undefined): boolean {
  const text = raw?.trim().toLowerCase();
  if (!text || ["false", "0", "no", "off"].includes(text)) return false;
  if (["true", "1", "yes", "on"].includes(text)) return true;
  throw new Error(
    `invalid ${name}: "${raw?.trim()}" is not a boolean. Use true or false — an input that cannot be ` +
      "read would otherwise be taken as false and the gate it controls switched off without notice.",
  );
}
