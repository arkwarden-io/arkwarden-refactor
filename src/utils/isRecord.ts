// SPDX-License-Identifier: AGPL-3.0-or-later

/** Is `value` a plain object-like record (not null, not an array)? */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
