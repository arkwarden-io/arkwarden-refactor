/**
 * The small phrases every native rule writes into its own evidence.
 *
 * A finding's `evidence` is read by a person deciding whether to act, so it is
 * written as prose rather than as a field dump — "3 variables in `modules/vpc`"
 * rather than `count=3 dir=modules/vpc`. That intent produced the same three
 * one-line helpers in three rule modules, which is three places for the same
 * sentence to drift: one rule saying "the repository root" while its neighbour
 * says "``" for the same directory is the kind of inconsistency a reader
 * notices and a test never does.
 *
 * Deliberately tiny and deliberately not a formatting library. English
 * pluralisation is irregular and these helpers do not pretend otherwise — they
 * cover the regular `-s` case and take the irregular form as an argument.
 */

/**
 * A directory as a finding names it. The empty string is the repository root,
 * which has no name to quote — writing it as an empty pair of backticks reads
 * as a bug in the report.
 */
export const where = (dir: string): string => (dir === "" ? "the repository root" : `\`${dir}\``);

/** `1 variable` / `3 variables` — the regular plural only. */
export const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

/**
 * Agreement for the verb that follows a count: `1 root module DECLARES` /
 * `3 root modules DECLARE`. Both forms are given because the ones these rules
 * need (`declares`/`declare`, `pins`/`pin`, `carries`/`carry`) are not derivable
 * from each other by a rule worth writing.
 */
export const verb = (n: number, singular: string, plural: string): string =>
  n === 1 ? singular : plural;
