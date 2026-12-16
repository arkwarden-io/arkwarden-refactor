// SPDX-License-Identifier: AGPL-3.0-or-later

/** `1 variable` / `3 variables` — the regular plural only. */
export const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

/**
 * Agreement for the verb that follows a count: `1 root module DECLARES` /
 * `3 root modules DECLARE`. Both forms are given because the ones these phrases
 * need are not derivable from each other by a rule worth writing.
 */
export const verb = (n: number, singular: string, plural: string): string =>
  n === 1 ? singular : plural;
