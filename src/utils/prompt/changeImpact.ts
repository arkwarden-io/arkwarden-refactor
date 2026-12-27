import { writeToolOutputFile } from "@arkwarden/sandbox/seal";
import { log } from "#app/utils/cli";
import { gitExec } from "#app/utils/gitExec";
import { parseDiffLines } from "#app/utils/unifiedDiff";

/**
 * Deterministic change-impact leads for Terraform review.
 *
 * On `checkout_pr` we hand the reviewer a supplemental, EXPLICITLY INCOMPLETE
 * list of where the PR's changed HCL declarations are referenced elsewhere in
 * the repo — the blast radius the raw diff alone doesn't show. It is a lead
 * list, never a coverage source: an empty artifact is not evidence of no wider
 * impact, and the authoritative diff read still governs the review.
 *
 * IaC-specific (vs. pullfrog's generic symbol grep): we extract only unambiguous
 * HCL declarations from the diff and grep their canonical REFERENCE form, so the
 * hits are real dependency edges rather than incidental identifier collisions:
 *   variable "x"        → `var.x`
 *   output   "x"        → `module.<caller>.x` (regex; same-repo callers only)
 *   resource "t" "n"    → `t.n`
 *   data     "t" "n"    → `data.t.n`
 *   module   "x"        → `module.x`
 *
 * All greps are word-bounded (`git grep -w`) so `var.env` doesn't match
 * `var.environment` and `aws_s3_bucket.this` doesn't match `..._this_backup`.
 *
 * The whole thing is best-effort: any failure degrades to "no artifact", never
 * a failed checkout.
 */

type ChangeKind = "added" | "removed";

interface ChangeLocation {
  path: string;
  line: number;
  kind: ChangeKind;
}

export interface ChangeImpactAtom {
  /** the declaration kind, for the artifact heading. */
  declaration: "variable" | "output" | "resource" | "data" | "module";
  /** human label, e.g. `var.instance_type` or `aws_s3_bucket.this`. */
  label: string;
  /** the pattern grepped (word-bounded) across `*.tf` / `*.tfvars`; also the dedup key. */
  ref: string;
  /** when true, `ref` is a POSIX regex (`git grep -E`); otherwise a fixed string (`-F`). */
  regex?: boolean;
  /** where in the diff this declaration was touched (first added or removed). */
  where: ChangeLocation;
}

export interface GrepHit {
  path: string;
  line: number;
  text: string;
}

/** a changed file, as returned by the GitHub pulls.listFiles API. */
export interface ChangedFile {
  filename: string;
  patch?: string | undefined;
  previous_filename?: string | undefined;
}

// bounds — a supplemental artifact must stay small enough to skim.
const MAX_ATOMS = 20;
const MAX_REFS_PER_ATOM = 6;
const MAX_EXCERPT = 160;
const MAX_BYTES = 16_000;

const TF_DECL_PATTERNS: Array<{
  declaration: ChangeImpactAtom["declaration"];
  re: RegExp;
  build: (m: RegExpMatchArray) => { label: string; ref: string; regex?: boolean };
}> = [
  {
    declaration: "resource",
    re: /^resource\s+"?([A-Za-z0-9_]+)"?\s+"?([A-Za-z0-9_-]+)"?/,
    build: (m) => ({ label: `${m[1]}.${m[2]}`, ref: `${m[1]}.${m[2]}` }),
  },
  {
    declaration: "data",
    re: /^data\s+"?([A-Za-z0-9_]+)"?\s+"?([A-Za-z0-9_-]+)"?/,
    build: (m) => ({ label: `data.${m[1]}.${m[2]}`, ref: `data.${m[1]}.${m[2]}` }),
  },
  {
    declaration: "variable",
    re: /^variable\s+"?([A-Za-z0-9_-]+)"?/,
    build: (m) => ({ label: `var.${m[1]}`, ref: `var.${m[1]}` }),
  },
  {
    declaration: "module",
    re: /^module\s+"?([A-Za-z0-9_-]+)"?/,
    build: (m) => ({ label: `module.${m[1]}`, ref: `module.${m[1]}` }),
  },
  {
    declaration: "output",
    re: /^output\s+"?([A-Za-z0-9_-]+)"?/,
    // an output is consumed as `module.<caller>.<name>`; grep that access form as
    // a regex rather than the bare `.<name>`, which would match every attribute
    // access named `<name>` in the tree (for common names like `id`/`arn` that is
    // pure noise). Precise within a monorepo whose callers live in the same
    // checkout; cross-repo consumers are invisible to a single-repo grep either way.
    build: (m) => ({
      label: `output.${m[1]}`,
      ref: `module\\.[A-Za-z0-9_-]+\\.${m[1]}`,
      regex: true,
    }),
  },
];

/** parse one declaration out of a source line, or null. */
function declarationOf(line: string): {
  declaration: ChangeImpactAtom["declaration"];
  label: string;
  ref: string;
  regex?: boolean;
} | null {
  const trimmed = line.trimStart();
  for (const p of TF_DECL_PATTERNS) {
    const m = trimmed.match(p.re);
    if (m) return { declaration: p.declaration, ...p.build(m) };
  }
  return null;
}

const locationKey = (path: string, line: number): string => `${path} ${line}`;

/**
 * Walk each changed file's unified-diff patch, pulling out the HCL declarations
 * that were added or removed and the set of added-line keys (so grep hits that
 * land on the PR's own new lines can be excluded — impact means EXISTING code
 * that references the changed thing).
 */
export function extractTerraformAtoms(files: ChangedFile[]): {
  atoms: ChangeImpactAtom[];
  addedLines: Set<string>;
} {
  const byRef = new Map<string, ChangeImpactAtom>();
  const addedLines = new Set<string>();

  for (const file of files) {
    if (!file.patch) continue;
    // only Terraform declarations matter here.
    if (!/\.(tf|tfvars)$/.test(file.filename)) continue;
    for (const patchLine of parseDiffLines(file.patch)) {
      if (patchLine.kind === "add") {
        const decl = declarationOf(patchLine.text);
        const where: ChangeLocation = {
          path: file.filename,
          line: patchLine.newLine,
          kind: "added",
        };
        addedLines.add(locationKey(file.filename, patchLine.newLine));
        if (decl && !byRef.has(decl.ref)) byRef.set(decl.ref, { ...decl, where });
      } else if (patchLine.kind === "remove") {
        const decl = declarationOf(patchLine.text);
        const oldPath = file.previous_filename ?? file.filename;
        if (decl && !byRef.has(decl.ref)) {
          byRef.set(decl.ref, {
            ...decl,
            where: { path: oldPath, line: patchLine.oldLine, kind: "removed" },
          });
        }
      }
    }
  }

  return { atoms: [...byRef.values()].slice(0, MAX_ATOMS), addedLines };
}

function excerpt(text: string): string {
  const t = text.trim();
  return t.length > MAX_EXCERPT ? `${t.slice(0, MAX_EXCERPT - 1)}…` : t;
}

/**
 * Render the artifact from already-collected grep hits. Pure: the caller
 * supplies the reference hits per atom (via a real `git grep` at runtime, or a
 * stub in tests). Bounded by MAX_REFS_PER_ATOM and MAX_BYTES.
 */
export function renderChangeImpactArtifact(params: {
  atoms: ChangeImpactAtom[];
  hitsByRef: Map<string, GrepHit[]>;
  addedLines: Set<string>;
  baseSha: string;
  headSha: string;
  fileCount: number;
  lookupError?: string | undefined;
}): { content: string; atomCount: number; referenceCount: number } {
  const header = [
    "# Change impact leads",
    "",
    "> Supplemental and explicitly incomplete. Read the authoritative `diffPath` TOC and raw lines first. Absence here is not evidence of no impact.",
    "",
    `Scope: base ${params.baseSha.slice(0, 7)}, head ${params.headSha.slice(0, 7)}; ${params.fileCount} changed file(s).`,
    "Each entry is a Terraform declaration this PR changed, followed by pre-existing references to it elsewhere in the tree (the PR's own new lines are excluded).",
    "",
  ];
  if (params.lookupError) header.push(`Reference lookup unavailable: ${params.lookupError}.`, "");

  let content = `${header.join("\n")}`;
  let atomCount = 0;
  let referenceCount = 0;

  for (const atom of params.atoms) {
    const hits = (params.hitsByRef.get(atom.ref) ?? []).filter(
      (h) => !params.addedLines.has(locationKey(h.path, h.line)),
    );
    if (hits.length === 0) continue;
    const shown = hits.slice(0, MAX_REFS_PER_ATOM);
    const note =
      hits.length > shown.length
        ? `${hits.length} reference(s); first ${shown.length} shown.`
        : `${hits.length} reference(s).`;
    const block = [
      "",
      `## \`${atom.label}\` (${atom.declaration})`,
      "",
      `Changed at: ${atom.where.kind} \`${atom.where.path}\`:${atom.where.line}`,
      `References: ${note}`,
      "",
      ...shown.map((h) => `- \`${h.path}\`:${h.line} — ${excerpt(h.text)}`),
      "",
    ].join("\n");
    if (Buffer.byteLength(content + block) > MAX_BYTES) break;
    content += block;
    atomCount++;
    referenceCount += hits.length;
  }

  if (atomCount === 0) {
    const empty =
      "\nNo pre-existing references found for the changed declarations. This is not evidence of no wider impact.\n";
    if (Buffer.byteLength(content + empty) <= MAX_BYTES) content += empty;
  }

  return { content: content.endsWith("\n") ? content : `${content}\n`, atomCount, referenceCount };
}

// bound the per-atom grep parse so a heavily-referenced module can't balloon
// memory; the renderer only shows MAX_REFS_PER_ATOM anyway but reports the count.
const MAX_HITS_PER_ATOM = 200;

/** parse `git grep -n` porcelain (`path:line:text`) into hits. */
export function parseGrepHits(output: string): GrepHit[] {
  const hits: GrepHit[] = [];
  for (const raw of output.split("\n")) {
    if (!raw) continue;
    const m = raw.match(/^(.*?):(\d+):(.*)$/);
    if (!m) continue;
    const [, path, lineStr, text] = m;
    if (path === undefined || lineStr === undefined) continue;
    hits.push({ path, line: Number.parseInt(lineStr, 10), text: text ?? "" });
    if (hits.length >= MAX_HITS_PER_ATOM) break;
  }
  return hits;
}

const MAX_STDERR_HEAD_CHARS = 200;

/**
 * Why `git grep` failed: its exit status and the head of its stderr. The status alone
 * ("exit 128") left the operator and the agent with no cause for the missing leads —
 * git names it on stderr (a missing blob in a partial clone, a dubious-ownership
 * refusal, a bad pathspec). Credentials a remote URL may carry are masked, and the
 * text is cut to one short line, since the note lands in the artifact the agent reads.
 */
export function describeGrepFailure(status: number, stderr: string): string {
  const head = stderr
    .replace(/(\/\/)[^/@\s]+@/g, "$1***@")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .slice(0, MAX_STDERR_HEAD_CHARS);
  return head ? `git grep exit ${status}: ${head}` : `git grep exit ${status}`;
}

/**
 * Runtime entry point: extract the changed declarations, grep the checked-out
 * head for pre-existing references to each, and write the artifact to tmpdir.
 * Returns null when there's nothing worth writing (no TF declarations changed).
 * Callers treat a thrown error as "no artifact" — this must never fail checkout.
 */
export function createChangeImpactArtifact(params: {
  files: ChangedFile[];
  tmpdir: string;
  pullNumber: number;
  baseSha: string;
  headSha: string;
}): { path: string; atomCount: number; referenceCount: number; bytes: number } | null {
  const { atoms, addedLines } = extractTerraformAtoms(params.files);
  if (atoms.length === 0) return null;

  const hitsByRef = new Map<string, GrepHit[]>();
  let lookupError: string | undefined;
  for (const atom of atoms) {
    let status = 0;
    let stderr = "";
    // word-bounded, tracked-files-only, skip-binary grep of the checked-out head.
    // `-w` keeps `var.env` from matching `var.environment`; `-E`/`-F` per atom
    // (outputs grep a `module.<caller>.<name>` regex, the rest fixed strings).
    // exit 1 = no matches (onError swallows it → ""); exit >1 = a real failure.
    const out = gitExec(
      [
        "grep",
        "-n",
        atom.regex ? "-E" : "-F",
        "-w",
        "-I",
        "--no-color",
        "-e",
        atom.ref,
        "--",
        "*.tf",
        "*.tfvars",
      ],
      {
        log: false,
        // a hit's path is compared with the file names GitHub gave, so it is not quoted
        config: { "core.quotePath": "false" },
        onError: (r) => {
          status = r.status;
          stderr = r.stderr;
        },
      },
    );
    if (status > 1) {
      lookupError = describeGrepFailure(status, stderr);
      continue;
    }
    hitsByRef.set(atom.ref, parseGrepHits(out));
  }

  const artifact = renderChangeImpactArtifact({
    atoms,
    hitsByRef,
    addedLines,
    baseSha: params.baseSha,
    headSha: params.headSha,
    fileCount: params.files.length,
    lookupError,
  });
  const path = writeToolOutputFile(
    params.tmpdir,
    `pr-${params.pullNumber}-${params.headSha.slice(0, 7)}-impact.md`,
    artifact.content,
  );
  log.debug(
    `» change impact: ${artifact.atomCount} atom(s), ${artifact.referenceCount} reference(s) → ${path}`,
  );
  return {
    path,
    atomCount: artifact.atomCount,
    referenceCount: artifact.referenceCount,
    bytes: Buffer.byteLength(artifact.content),
  };
}
