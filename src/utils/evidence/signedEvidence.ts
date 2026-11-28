/**
 * The run's SIGNED EVIDENCE bundle — the one envelope the Infraweaver Cloud keeps for every
 * engine (see "Signed evidence upload" in the Cloud API docs):
 *
 *   - a FLAT directory of the compliance artefacts the emit tools wrote this run
 *     (`terraform_emit_evidence`, `_oscal`, `_vex`) and a small `manifest.json`;
 *   - `SHA256SUMS`, in `sha256sum` format, which lists EVERY file by its bare name,
 *     `manifest.json` included;
 *   - `SHA256SUMS.sigstore.json`, a keyless (GitHub Actions OIDC) Sigstore bundle in the
 *     protobuf-JSON format (media type `…bundle.v0.3+json`) holding a MESSAGE SIGNATURE over
 *     the exact bytes of `SHA256SUMS`. Never a DSSE attestation: the Cloud verifies the
 *     signature over `SHA256SUMS` itself and refuses an envelope, whose payload it would
 *     verify instead.
 *
 * Anyone can then check, from the repository alone, which workflow wrote the evidence and
 * that it is as written:
 *
 *   cosign verify-blob --bundle SHA256SUMS.sigstore.json \
 *     --certificate-identity-regexp '^https://github.com/<owner>/<repo>/' \
 *     --certificate-oidc-issuer https://token.actions.githubusercontent.com \
 *     SHA256SUMS && sha256sum --check SHA256SUMS
 *
 * What is signed is what the emit tools WROTE: a file the agent edited afterwards is left
 * out, never signed as the tool's output.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import * as core from "@actions/core";
import { fetchSigstoreOidcToken } from "@infraweaver-io/attest/keylessOidc";
import {
  assertBundleLatest,
  bundleFromJSON,
  bundleToJSON,
  toMessageSignatureBundle,
} from "@sigstore/bundle";
import {
  type Artifact,
  type BundleBuilderOptions,
  FulcioSigner,
  MessageSignatureBundleBuilder,
  RekorWitness,
  type Signature,
} from "@sigstore/sign";
import { EVIDENCE_FILE, OSCAL_FILE, VEX_FILE } from "#app/brand";
import { gitBlobId } from "#app/mcp/terraform/emittedArtefacts";
import { registerSecret } from "#app/utils/redact";

export const MANIFEST_SCHEMA = "infraweaver/evidence-manifest/v1";
/** The Cloud's kinds are `import` (the Import engine) and `review` (this one). */
const MANIFEST_KIND = "review";
export const MANIFEST_FILE = "manifest.json";
export const SUMS_FILE = "SHA256SUMS";
export const BUNDLE_FILE = "SHA256SUMS.sigstore.json";

/** One object in storage is at most 25 MiB, a bundle lists at most 200 files. */
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_LISTED_FILES = 200;
/** What one run signs and uploads in all: past it a file is left out. */
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;

/** The file types the Cloud's evidence bucket takes (`.json`, `.md`, `.txt`, `.png`, `.pdf`). */
const ALLOWED_SUFFIX = /\.(json|md|txt|png|pdf)$/i;
/** A bare file name the Cloud accepts: no path, no `..`. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** The names the bundle uses itself (compared without case: the Cloud ignores case too). */
const RESERVED = new Set([SUMS_FILE, BUNDLE_FILE, MANIFEST_FILE].map((n) => n.toLowerCase()));

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const WORKFLOW_RUN = /^[0-9]+$/;
const RUN_ID = /^[A-Za-z0-9._:-]{1,128}$/;

interface ManifestFile {
  name: string;
  role: string;
  bytes: number;
}

interface EvidenceManifest {
  schema: typeof MANIFEST_SCHEMA;
  kind: typeof MANIFEST_KIND;
  repository: string;
  run_id: string;
  workflow_run_id: string;
  commit: string;
  created_at: string;
  files: ManifestFile[];
}

/** A file read from where an emit tool wrote it, ready to go into the bundle. */
export interface EvidenceCandidate {
  name: string;
  role: string;
  content: Buffer;
}

/** The role the manifest gives a file: the kind of artefact the emit tool wrote. */
function roleOf(name: string): string {
  if (name === EVIDENCE_FILE) return "evidence";
  if (name === VEX_FILE) return "vex";
  if (name === OSCAL_FILE) return "oscal";
  return "document";
}

/**
 * The files of this run's emit tools that can be signed, with why each other one was left
 * out. `emitted` is the session's record of what the tools wrote — an absolute path to the
 * git blob ids of the versions written — so a file that no longer holds what a tool wrote
 * (the agent edited it), a link, a file too big for storage, a name the Cloud would refuse
 * or a type its bucket does not take is skipped rather than signed.
 */
export function selectEvidenceFiles(emitted: Record<string, string[]> | undefined): {
  files: EvidenceCandidate[];
  skipped: string[];
} {
  const files: EvidenceCandidate[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  // never more than the Cloud lists: the manifest is one of them
  const room = MAX_LISTED_FILES - 1;
  for (const [path, blobs] of Object.entries(emitted ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const name = basename(path);
    // a detached signature or an old Sigstore bundle is no evidence of its own: the bundle's
    // signature is the one that counts
    if (!ALLOWED_SUFFIX.test(name) || /\.sigstore\.json$/i.test(name)) continue;
    const why = (reason: string) => skipped.push(`${name}: ${reason}`);
    if (!NAME.test(name) || name.includes("..")) {
      why("not a name the Cloud takes (letters, digits, '.', '_', '-', at most 128)");
      continue;
    }
    if (RESERVED.has(name.toLowerCase())) {
      why("a name the bundle uses itself");
      continue;
    }
    if (seen.has(name.toLowerCase())) {
      why("another emitted file has the same name");
      continue;
    }
    if (files.length >= room) {
      why(`more than ${MAX_LISTED_FILES} files`);
      continue;
    }
    let content: Buffer;
    try {
      const stat = lstatSync(path);
      if (!stat.isFile()) {
        why("not a regular file");
        continue;
      }
      if (stat.size > MAX_FILE_BYTES) {
        why("over 25 MiB");
        continue;
      }
      if (total + stat.size > MAX_TOTAL_BYTES) {
        why("over 50 MiB of evidence in all");
        continue;
      }
      content = readFileSync(path);
    } catch {
      why("unreadable");
      continue;
    }
    if (!blobs.includes(gitBlobId(content))) {
      why("no longer what the emit tool wrote");
      continue;
    }
    seen.add(name.toLowerCase());
    total += content.length;
    files.push({ name, role: roleOf(name), content });
  }
  return { files, skipped };
}

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

export interface BundleInput {
  files: EvidenceCandidate[];
  /** `owner/name`, the repository the workflow runs in. */
  repository: string;
  /** The commit the workflow ran on: the one the signing certificate names (`GITHUB_SHA`). */
  commit: string;
  /** The GitHub workflow run (`GITHUB_RUN_ID`), which the Cloud holds equal to the run token's. */
  workflowRunId: string;
  /** This engine run's id. */
  runId?: string;
  createdAt?: string;
}

export interface WrittenBundle {
  dir: string;
  manifest: EvidenceManifest;
  /** The exact text of `SHA256SUMS`: what is signed. */
  sums: string;
}

/**
 * Write the flat directory — the files, `manifest.json`, `SHA256SUMS` — to `dir` (which
 * must exist and be empty). Throws, naming the field, on a value the Cloud would refuse.
 */
export function writeEvidenceDir(dir: string, input: BundleInput): WrittenBundle {
  if (!REPOSITORY.test(input.repository)) {
    throw new Error(`GITHUB_REPOSITORY must be owner/name, got '${input.repository}'`);
  }
  if (!COMMIT.test(input.commit)) throw new Error("GITHUB_SHA must be the hex digits of a commit");
  if (!WORKFLOW_RUN.test(input.workflowRunId)) {
    throw new Error("GITHUB_RUN_ID must be the number of the workflow run");
  }
  const runId = input.runId ?? randomUUID();
  if (!RUN_ID.test(runId)) throw new Error("run_id must be letters, digits, '.', '_', ':' or '-'");
  if (input.files.length === 0) throw new Error("no file to sign");

  const files = [...input.files].sort((a, b) => a.name.localeCompare(b.name));
  const manifest: EvidenceManifest = {
    schema: MANIFEST_SCHEMA,
    kind: MANIFEST_KIND,
    repository: input.repository,
    run_id: runId,
    workflow_run_id: input.workflowRunId,
    commit: input.commit,
    created_at: input.createdAt ?? new Date().toISOString(),
    files: files.map((f) => ({ name: f.name, role: f.role, bytes: f.content.length })),
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;

  mkdirSync(dir, { recursive: true });
  const listed: { name: string; content: Buffer | string }[] = [
    ...files.map((f) => ({ name: f.name, content: f.content })),
    { name: MANIFEST_FILE, content: manifestText },
  ];
  for (const item of listed) writeFileSync(join(dir, item.name), item.content);
  // `sha256sum` format: the digest, two spaces, the bare name, a newline after every line
  const sums = listed
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((item) => `${sha256(item.content)}  ${item.name}\n`)
    .join("");
  writeFileSync(join(dir, SUMS_FILE), sums);
  return { dir, manifest, sums };
}

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

/** A PEM certificate as the DER bytes a Sigstore bundle holds. */
function pemToDer(pem: string): Buffer {
  return Buffer.from(
    pem
      .split("\n")
      .filter((line) => !line.startsWith("-----"))
      .join(""),
    "base64",
  );
}

/**
 * Sigstore-js packages a message signature as a v0.2 bundle with a certificate CHAIN. The
 * Cloud takes the v0.3 form (one leaf certificate, as cosign 3 writes it), so the packaging
 * is the one thing this overrides.
 */
class V03MessageSignatureBundleBuilder extends MessageSignatureBundleBuilder {
  protected override async package(artifact: Artifact, signature: Signature) {
    return toMessageSignatureBundle({
      digest: createHash("sha256").update(artifact.data).digest(),
      signature: signature.signature,
      // Fulcio always answers a certificate; a bare key is not a keyless signature
      ...(signature.key.$case === "x509Certificate"
        ? { certificate: pemToDer(signature.key.certificate) }
        : {}),
      certificateChain: false,
    });
  }
}

/** What signing is built from; tests replace both with local fakes. */
export type SigningParts = Pick<BundleBuilderOptions, "signer" | "witnesses">;

/** Fulcio and Rekor, with the job's own OIDC identity. */
function liveSigningParts(): SigningParts {
  return {
    signer: new FulcioSigner({
      identityProvider: {
        getToken: async () => {
          const token = await fetchSigstoreOidcToken();
          // Sigstore-js repeats the token in some of its errors: it must never print
          registerSecret(token);
          core.setSecret(token);
          return token;
        },
      },
    }),
    witnesses: [new RekorWitness({})],
  };
}

/**
 * Keyless-sign `sums` — the bytes of `SHA256SUMS` — with the workflow's GitHub Actions
 * OIDC identity, and record the signature in the public Rekor log. NETWORK. Returns the
 * protobuf-JSON bundle as a JSON string.
 */
export async function signSums(
  sums: string,
  parts: SigningParts = liveSigningParts(),
): Promise<string> {
  const builder = new V03MessageSignatureBundleBuilder(parts);
  const bundle = await builder.create({ data: Buffer.from(sums, "utf8") });
  const json = `${JSON.stringify(bundleToJSON(bundle), null, 2)}\n`;
  assertMessageSignatureBundle(json, sums);
  return json;
}

/**
 * Throws unless `json` is the bundle the Cloud takes for `sums`: a v0.3 protobuf-JSON
 * Sigstore bundle with a `messageSignature` whose SHA-256 digest is that of the exact
 * bytes of `sums`, a certificate and a transparency-log entry — and no `dsseEnvelope`.
 */
export function assertMessageSignatureBundle(json: string, sums: string): void {
  let bundle: unknown;
  try {
    bundle = JSON.parse(json);
  } catch {
    throw new Error("the Sigstore bundle is not JSON");
  }
  const b = bundle as Record<string, unknown> | null;
  if (typeof b !== "object" || b === null || Array.isArray(b)) {
    throw new Error("the Sigstore bundle is not an object");
  }
  if (
    typeof b.mediaType !== "string" ||
    !/^application\/vnd\.dev\.sigstore\.bundle\.v0\.3\+json$/.test(b.mediaType)
  ) {
    throw new Error(
      `the Sigstore bundle is not the v0.3 protobuf-JSON format (${String(b.mediaType)})`,
    );
  }
  if ("dsseEnvelope" in b)
    throw new Error("the Sigstore bundle is a DSSE envelope, not a message signature");
  const message = b.messageSignature as
    | { messageDigest?: { algorithm?: unknown; digest?: unknown }; signature?: unknown }
    | undefined;
  if (typeof message !== "object" || message === null) {
    throw new Error("the Sigstore bundle has no messageSignature");
  }
  if (
    message.messageDigest?.algorithm !== "SHA2_256" ||
    message.messageDigest.digest !== createHash("sha256").update(sums, "utf8").digest("base64")
  ) {
    throw new Error("the signature's digest is not the SHA-256 of SHA256SUMS");
  }
  if (typeof message.signature !== "string" || message.signature === "") {
    throw new Error("the Sigstore bundle holds no signature");
  }
  const material = b.verificationMaterial as
    | { certificate?: unknown; tlogEntries?: unknown }
    | undefined;
  if (!material?.certificate) throw new Error("the Sigstore bundle holds no signing certificate");
  if (!Array.isArray(material.tlogEntries) || material.tlogEntries.length === 0) {
    throw new Error("the Sigstore bundle holds no transparency-log entry");
  }
  // v0.3: every log entry carries an inclusion proof with its checkpoint
  for (const entry of material.tlogEntries as { inclusionProof?: { checkpoint?: unknown } }[]) {
    if (!entry?.inclusionProof?.checkpoint) {
      throw new Error(
        "a transparency-log entry in the Sigstore bundle has no inclusion proof with a checkpoint",
      );
    }
  }
  try {
    assertBundleLatest(bundleFromJSON(bundle));
  } catch (error) {
    const fields = (error as { fields?: string[] }).fields;
    throw new Error(
      `the Sigstore bundle is not a valid v0.3 bundle${fields?.length ? ` (${fields.join(", ")})` : ""}`,
    );
  }
}
