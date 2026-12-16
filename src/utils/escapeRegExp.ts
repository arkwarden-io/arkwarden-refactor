// SPDX-License-Identifier: AGPL-3.0-only

/** `text` with every regular-expression metacharacter, backslash included, escaped so it matches literally. */
export function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}
