/**
 * Upper bounds in a version constraint, and whether a change loosens one.
 *
 * `arkwarden-import` writes `< 5.16.0` on a provider whose newer release is known to produce
 * configuration Terraform rejects, and a person writes `< 6.0` to stay clear of a major. A bump that
 * rewrites such a constraint to `~> 5.0`, or pins the version the cap excluded, walks straight back
 * into what the cap kept out. The major-version guard cannot see it: nothing crosses a major.
 *
 * Only an EXPLICIT cap is kept (`<` or `<=` in the constraint). An exact pin, or `~>`, is the
 * ordinary way a dependency is bumped and is not a cap. A cap that is replaced by a constraint this
 * cannot read is refused, not waved through: what cannot be read cannot be shown to keep the cap.
 * Versions have any number of numeric segments and an optional pre-release, as in go-version;
 * a missing segment is 0. Pure: no registry, no network.
 */

interface Ceiling {
  parts: number[];
  /** the pre-release suffix of the version, if it has one (`beta1` in `5.16.0-beta1`) */
  pre: string | null;
  /** true for `<=` and an exact version: the version itself is admitted */
  inclusive: boolean;
}

interface Parsed {
  parts: number[];
  pre: string | null;
}

function parseVersion(text: string): Parsed | null {
  const m = /^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text.trim());
  if (!m?.[1]) return null;
  return { parts: m[1].split(".").map(Number), pre: m[2] ?? null };
}

function comparePre(a: string | null, b: string | null): number {
  // a release is above any of its pre-releases
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const pa = a.split(".");
  const pb = b.split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : null;
    const ny = /^\d+$/.test(y) ? Number(y) : null;
    if (nx !== null && ny !== null) {
      if (nx !== ny) return nx - ny;
    } else if (nx !== null) return -1;
    else if (ny !== null) return 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function compare(a: Ceiling, b: Ceiling): number {
  for (let i = 0; i < Math.max(a.parts.length, b.parts.length); i++) {
    const d = (a.parts[i] ?? 0) - (b.parts[i] ?? 0);
    if (d !== 0) return d;
  }
  const pre = comparePre(a.pre, b.pre);
  if (pre !== 0) return pre;
  // at the same version, `< X` admits less than `<= X`
  return Number(a.inclusive) - Number(b.inclusive);
}

const CLAUSE = /^\s*(~>|<=|>=|!=|=|<|>)?\s*(\S+)\s*$/;

/** the highest version a constraint admits, null when it has no upper limit, "unreadable" when a clause cannot be read */
function ceilingOf(constraint: string): Ceiling | null | "unreadable" {
  let found: Ceiling | null = null;
  for (const clause of constraint.split(",")) {
    const m = CLAUSE.exec(clause);
    if (!m) return "unreadable";
    const op = m[1] ?? "=";
    const v = parseVersion(m[2] ?? "");
    if (!v) return "unreadable";
    let limit: Ceiling | null = null;
    if (op === "<") limit = { ...v, inclusive: false };
    else if (op === "<=" || op === "=") limit = { ...v, inclusive: true };
    else if (op === "~>") {
      // the last given segment may rise; the one before it is the ceiling:
      // `~> 5.1.2` is below 5.2, `~> 5.1` and `~> 5` below 6, `~> 5.1.2.3` below 5.1.3
      const keep = Math.max(v.parts.length - 1, 1);
      const parts = v.parts.slice(0, keep);
      parts[keep - 1] = (parts[keep - 1] ?? 0) + 1;
      limit = { parts, pre: null, inclusive: false };
    }
    if (limit && (!found || compare(limit, found) < 0)) found = limit;
  }
  return found;
}

/** true when the constraint states an upper limit with `<` or `<=` (whether or not it can be read) */
export function hasUpperBoundCap(constraint: string): boolean {
  return constraint.split(",").some((clause) => /^\s*<=?/.test(clause));
}

const squash = (c: string) => c.replace(/\s+/g, "");

/**
 * How `after` treats the explicit upper bound of `before`:
 *  - `"loosened"`: it admits a version above the bound (a raised or removed bound, a `~>` that
 *    reaches past it, a pin of a version it excluded);
 *  - `"unreadable"`: the bound, or what replaced it, cannot be read, so keeping it cannot be shown;
 *  - `null`: kept, tightened, unchanged, or `before` had no explicit bound.
 * A constraint that did not change is never reported, readable or not.
 */
export function upperBoundChange(
  before: string | null,
  after: string | null,
): "loosened" | "unreadable" | null {
  if (!before || !hasUpperBoundCap(before)) return null;
  if (after !== null && squash(after) === squash(before)) return null;
  // a removed constraint is a float
  if (after === null || after.trim() === "") return "loosened";
  const was = ceilingOf(before);
  if (was === "unreadable") return "unreadable";
  const now = ceilingOf(after);
  if (now === "unreadable") return "unreadable";
  if (was === null) return null;
  if (now === null) return "loosened";
  return compare(now, was) > 0 ? "loosened" : null;
}

/** true when `after` does not keep the explicit upper bound of `before`, for either reason above */
export function loosensUpperBound(before: string | null, after: string | null): boolean {
  return upperBoundChange(before, after) !== null;
}

/** the lowest version a constraint admits, as far as its clauses say one */
function floorOf(constraint: string): Ceiling | null {
  let found: Ceiling | null = null;
  for (const clause of constraint.split(",")) {
    const m = CLAUSE.exec(clause);
    const op = m?.[1] ?? "=";
    const v = parseVersion(m?.[2] ?? "");
    if (!v) return null;
    if (op === "<" || op === "<=" || op === "!=") continue;
    const limit = { ...v, inclusive: true };
    if (!found || compare(limit, found) > 0) found = limit;
  }
  return found;
}

/**
 * True when every version `after` admits is older than every one `before` did: a downgrade, such
 * as `5.40.0` to `5.1.0`. A constraint that still admits some version of the old range (`~> 5.40`
 * to `~> 5.0`), or one that cannot be read, is not reported.
 */
export function downgradesVersion(before: string | null, after: string | null): boolean {
  if (!before || !after) return false;
  const floor = floorOf(before);
  const ceiling = ceilingOf(after);
  if (!floor || !ceiling || ceiling === "unreadable") return false;
  return compare(ceiling, floor) < 0;
}
