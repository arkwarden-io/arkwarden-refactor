/**
 * The compliance artefacts this run's emit tools wrote, and whether a push
 * carries them exactly as written.
 *
 * `terraform_emit_evidence` (and the OSCAL and VEX emitters) write into the
 * workspace — `compliance/…` by default — because the artefact is meant to be
 * committed beside the change it describes: a Refactor PR names its evidence
 * bundle so a reviewer can run `verify-evidence` on it. A guarded mode's push is
 * Terraform-only, which refused that file and sent the agent into untracking it.
 *
 * Opening `compliance/**` would let the agent commit anything there. What is
 * admitted instead is narrower: a path one of these tools wrote this run, with
 * the bytes it wrote. An edited artefact, or a file that only looks like one,
 * is still refused.
 */
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { writeHarnessFile } from "#app/mcp/sandboxSeal";
import { scanSessionOf } from "#app/mcp/terraform/scanSession";

/** the directory every emit tool writes to by default, repo-relative. */
const ARTEFACT_DIR = "compliance/";

/** The id git gives a blob with these contents — what `git rev-parse HEAD:<path>` prints. */
export function gitBlobId(bytes: string | Uint8Array): string {
  const content = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes);
  return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

/** Write an emit tool's artefact to `path` (absolute) and remember the bytes written. */
export function writeEmittedArtefact(
  toolState: Parameters<typeof scanSessionOf>[0],
  path: string,
  bytes: string,
): void {
  // in place, never through a link the shell planted at the path (the workspace is shell-writable)
  writeHarnessFile(path, bytes, 0o644);
  const session = scanSessionOf(toolState);
  session.emittedArtefacts ??= {};
  const written = session.emittedArtefacts;
  const key = resolve(path);
  // every version: an emit re-run after the first was committed leaves the
  // commit holding the earlier bytes, which the tool wrote just the same
  written[key] = [...new Set([...(written[key] ?? []), gitBlobId(bytes)])];
}

/**
 * True when `file` — repo-relative, as `git diff` names it — is an artefact an
 * emit tool wrote this run and `committedBlob` (its blob id at the pushed
 * commit, null when absent) is one of the versions it wrote.
 */
export function isUnchangedEmittedArtefact(
  toolState: Parameters<typeof scanSessionOf>[0],
  repoTop: string,
  file: string,
  committedBlob: string | null,
): boolean {
  // only where the emit tools write by default: an `output_path` aimed at
  // `.github/CODEOWNERS` or `package.json` would otherwise replace that file
  // with an artefact and pass as "committed as emitted"
  if (!file.startsWith(ARTEFACT_DIR)) return false;
  const written = scanSessionOf(toolState).emittedArtefacts?.[resolve(repoTop, file)];
  return committedBlob !== null && (written?.includes(committedBlob) ?? false);
}
