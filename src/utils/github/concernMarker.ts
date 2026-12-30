/**
 * The machine-readable link from a remediation pull request to the concerns it fixes: one HTML
 * comment at the end of the body, `<!-- arkwarden:concerns=<id>,<id> -->`. The Cloud reads it to
 * credit the PR to the remediation that asked for it, so it is written by code only: a body the
 * model supplies has any copy of it stripped, and the engine appends the one it derived.
 */

const CONCERN_ID = /^[0-9a-f]+$/;

/** every marker in a body, terminated or not (an unterminated one would hide the real one) */
const MARKER = /<!--\s*arkwarden:concerns\s*=[\s\S]*?(?:-->|$)/gi;
const MARKER_IDS = /<!--\s*arkwarden:concerns\s*=\s*([^>]*?)\s*-->/gi;

/** sorted, de-duplicated, hex-only */
function normalized(ids: readonly string[]): string[] {
  return [...new Set(ids.map((id) => id.trim()).filter((id) => CONCERN_ID.test(id)))].sort();
}

/** the marker for these concern ids, or "" when none is a concern id */
export function concernMarker(ids: readonly string[]): string {
  const valid = normalized(ids);
  return valid.length === 0 ? "" : `<!-- arkwarden:concerns=${valid.join(",")} -->`;
}

/** the body with every concern marker removed, those a removal joins together included */
export function stripConcernMarkers(body: string): string {
  let stripped = body;
  let previous: string;
  do {
    previous = stripped;
    stripped = previous.replace(MARKER, "");
  } while (stripped !== previous);
  return stripped;
}

/** the ids of the last well-formed marker in a body ([] when there is none) */
export function readConcernMarker(body: string): string[] {
  const last = [...body.matchAll(MARKER_IDS)].at(-1);
  return last?.[1] ? normalized(last[1].split(",")) : [];
}

/** the body with its markers replaced by the one for `ids` (appended last), or none when empty */
export function withConcernMarker(body: string, ids: readonly string[]): string {
  const stripped = stripConcernMarkers(body);
  const marker = concernMarker(ids);
  return marker ? `${stripped.replace(/\s+$/, "")}\n${marker}` : stripped;
}
