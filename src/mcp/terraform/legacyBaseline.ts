// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The version 1 findings baseline, which this Action wrote up to 0.2.8.
 *
 * `@arkwarden/scan` reads version 2 only (a finding is keyed on rule, file and enclosing resource)
 * and treats a file of another version as no baseline: the gate fails closed and says so, but the
 * report `assess` diffs against would drop its comparison without a word. This names the file for
 * that path. It never accepts anything: a version 1 key cannot name a resource, and the gate keeps
 * the scanner's reading.
 *
 * The file that applies is the one the scanner would read: the base ref's on a pull request run
 * (a change must not judge itself by its own copy), the checkout's otherwise.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CLI_BIN } from "#app/brand";
import {
  BASELINE_FILENAME,
  BaseRefUnavailableError,
  type GateBase,
  gateBase,
  readFileAtBaseRef,
} from "#app/scan/index";

const LEGACY_VERSION = 1;
const WRITE_AGAIN = `${CLI_BIN} assess --write-baseline`;

/** The version 1 baseline that applies to a run, if there is one. */
export type LegacyBaselineRead =
  | { kind: "none" }
  | {
      kind: "legacy";
      /** where it was read from, for the message */
      where: string;
      /** the entries, or null when the file is version 1 but holds no readable key list */
      keys: Set<string> | null;
    };

/** The entries of a version 1 baseline text; `undefined` when the text is not one. */
function parseLegacy(raw: string): { keys: Set<string> | null } | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (
    !doc ||
    typeof doc !== "object" ||
    (doc as { version?: unknown }).version !== LEGACY_VERSION
  ) {
    return undefined;
  }
  const keys = (doc as { keys?: unknown }).keys;
  if (!Array.isArray(keys)) return { keys: null };
  return { keys: new Set(keys.filter((k): k is string => typeof k === "string")) };
}

/**
 * The version 1 baseline the scanner would have read for this run and did not accept. A
 * pull request run reads the base ref's file (never the change's own); one whose base cannot be
 * read, or that names none, has no baseline at all, which the scanner already says.
 */
export function readLegacyBaseline(cwd: string, gated: GateBase = gateBase()): LegacyBaselineRead {
  if (gated.kind === "none-trusted") return { kind: "none" };
  let raw: string;
  let where: string;
  if (gated.kind === "not-a-pr") {
    const path = join(cwd, BASELINE_FILENAME);
    if (!existsSync(path)) return { kind: "none" };
    try {
      raw = readFileSync(path, "utf-8");
    } catch {
      return { kind: "none" };
    }
    where = "";
  } else {
    let source: ReturnType<typeof readFileAtBaseRef>;
    try {
      source = readFileAtBaseRef(cwd, gated.ref, BASELINE_FILENAME);
    } catch (error) {
      if (error instanceof BaseRefUnavailableError) return { kind: "none" };
      throw error;
    }
    if (source.kind !== "file") return { kind: "none" };
    raw = source.raw;
    where = ` on the base ref (${source.ref})`;
  }
  const legacy = parseLegacy(raw);
  return legacy ? { kind: "legacy", where, keys: legacy.keys } : { kind: "none" };
}

/**
 * The warning for a surface that has no baseline to compare with (`assess`'s report), or
 * `undefined` when the file that applies is not a version 1 baseline.
 */
export function legacyBaselineWarning(
  cwd: string,
  gated: GateBase = gateBase(),
): string | undefined {
  const legacy = readLegacyBaseline(cwd, gated);
  if (legacy.kind === "none") return undefined;
  return (
    `${BASELINE_FILENAME}${legacy.where} is a version 1 baseline, which this version no longer reads, so the ` +
    `report has no baseline to compare against — write it again with ${WRITE_AGAIN}.`
  );
}
