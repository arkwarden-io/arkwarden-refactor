// SPDX-License-Identifier: AGPL-3.0-or-later

import { PRODUCT_SLUG } from "#app/brand";

/**
 * Thread properties on a host whose comments carry none (GitHub, GitLab): each property is a hidden
 * line at the end of the first comment, `<!-- arkwarden:prop key=<encoded> value=<encoded> -->`,
 * invisible in the rendered comment. A client honours them only on a comment its own identity
 * wrote, so a person who pastes a marker into their own comment gains nothing.
 */
const PROPERTY_MARKER = new RegExp(`<!-- ${PRODUCT_SLUG}:prop key=(\\S+) value=(\\S*) -->`, "g");

// `-` is encoded too: `--` is not allowed inside an HTML comment.
const enc = (s: string): string => encodeURIComponent(s).replace(/-/g, "%2D");

/** `body` with one marker line per property appended, or `body` unchanged when there are none. */
export function appendMarkers(
  body: string,
  properties: Readonly<Record<string, string>> | undefined,
): string {
  const markers = Object.entries(properties ?? {}).map(
    ([key, value]) => `<!-- ${PRODUCT_SLUG}:prop key=${enc(key)} value=${enc(value)} -->`,
  );
  return markers.length === 0 ? body : `${body}\n\n${markers.join("\n")}`;
}

export function readMarkers(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of body.matchAll(PROPERTY_MARKER)) {
    try {
      out[decodeURIComponent(match[1] ?? "")] = decodeURIComponent(match[2] ?? "");
    } catch {
      // a malformed escape is not ours
    }
  }
  return out;
}
