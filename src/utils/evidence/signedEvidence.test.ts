import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitBlobId } from "#app/mcp/terraform/emittedArtefacts";
import { fakeParts } from "#app/utils/evidence/__fixtures__/fakeSigning";
import {
  assertMessageSignatureBundle,
  MANIFEST_SCHEMA,
  selectEvidenceFiles,
  signSums,
  writeEvidenceDir,
} from "#app/utils/evidence/signedEvidence";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

// Every scratch directory is removed after its test: /tmp is often RAM-backed, and each run of
// this file used to leave about 60 MB behind per directory.
const scratchDirs: string[] = [];
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "infraweaver-evidence-test-"));
  scratchDirs.push(dir);
  return dir;
}

/** A file an emit tool "wrote": on disk, and recorded the way `writeEmittedArtefact` records it. */
function emitted(dir: string, name: string, text: string): [string, string[]] {
  const path = join(dir, name);
  writeFileSync(path, text);
  return [path, [gitBlobId(text)]];
}

describe("selectEvidenceFiles", () => {
  it("takes what the emit tools wrote, with a role for each kind of artefact", () => {
    const dir = scratch();
    const files = selectEvidenceFiles({
      ...Object.fromEntries([
        emitted(dir, "infraweaver-evidence.json", '{"a":1}\n'),
        emitted(dir, "infraweaver-vex.cdx.json", '{"v":1}\n'),
        emitted(dir, "infraweaver-oscal.json", '{"o":1}\n'),
        emitted(dir, "plan-notes.md", "# notes\n"),
      ]),
    });
    expect(files.skipped).toEqual([]);
    expect(files.files.map((f) => [f.name, f.role])).toEqual([
      ["infraweaver-evidence.json", "evidence"],
      ["infraweaver-oscal.json", "oscal"],
      ["infraweaver-vex.cdx.json", "vex"],
      ["plan-notes.md", "document"],
    ]);
  });

  it("leaves out a file that is no longer what the tool wrote, a link, and names the Cloud would refuse", () => {
    const dir = scratch();
    const [editedPath, editedBlobs] = emitted(dir, "edited.json", "{}\n");
    writeFileSync(editedPath, '{"the agent edited this":true}\n');
    const [realPath] = emitted(dir, "real.json", "{}\n");
    const linkPath = join(dir, "link.json");
    symlinkSync(realPath, linkPath);
    const bad = emitted(dir, "has space.json", "{}\n");
    const reserved = emitted(dir, "manifest.json", "{}\n");
    mkdirSync(join(dir, "sub"));
    const dup = emitted(join(dir, "sub"), "Real.JSON", "{}\n");
    const detached = emitted(dir, "infraweaver-evidence.json.sig", "sig\n");
    const oldBundle = emitted(dir, "infraweaver-evidence.json.sigstore.json", "{}\n");

    const result = selectEvidenceFiles({
      [editedPath]: editedBlobs,
      [realPath]: [gitBlobId("{}\n")],
      [linkPath]: [gitBlobId("{}\n")],
      [bad[0]]: bad[1],
      [reserved[0]]: reserved[1],
      [dup[0]]: dup[1],
      [detached[0]]: detached[1],
      [oldBundle[0]]: oldBundle[1],
    });

    expect(result.files.map((f) => f.name)).toEqual(["real.json"]);
    expect(result.skipped.join("\n")).toContain("edited.json: no longer what the emit tool wrote");
    expect(result.skipped.join("\n")).toContain("link.json: not a regular file");
    expect(result.skipped.join("\n")).toContain("has space.json: not a name the Cloud takes");
    expect(result.skipped.join("\n")).toContain("manifest.json: a name the bundle uses itself");
    expect(result.skipped.join("\n")).toContain(
      "Real.JSON: another emitted file has the same name",
    );
    // a detached signature or an old attestation is no evidence: not even mentioned
    expect(result.skipped.join("\n")).not.toContain(".sig");
  });

  it("matches what the tool wrote by its bytes, not by decoding them as text", () => {
    const dir = scratch();
    const path = join(dir, "figure.png");
    const bytes = Buffer.from([0x89, 0x50, 0xff, 0xfe, 0x00, 0x80]);
    writeFileSync(path, bytes);
    const { files } = selectEvidenceFiles({ [path]: [gitBlobId(bytes)] });
    expect(files.map((f) => f.name)).toEqual(["figure.png"]);
  });

  it("leaves out what would take a run past 50 MiB in all", () => {
    const dir = scratch();
    const big = "x".repeat(20 * 1024 * 1024);
    const emittedFiles = Object.fromEntries(
      ["a.txt", "b.txt", "c.txt"].map((n) => emitted(dir, n, big)),
    );
    const { files, skipped } = selectEvidenceFiles(emittedFiles);
    expect(files.map((f) => f.name)).toEqual(["a.txt", "b.txt"]);
    expect(skipped).toEqual(["c.txt: over 50 MiB of evidence in all"]);
  });

  it("signs nothing when nothing was emitted", () => {
    expect(selectEvidenceFiles(undefined)).toEqual({ files: [], skipped: [] });
  });
});

describe("writeEvidenceDir", () => {
  const files = [
    { name: "b-report.json", role: "evidence", content: Buffer.from('{"b":2}\n') },
    { name: "a-notes.md", role: "document", content: Buffer.from("# a\n") },
  ];

  it("writes a flat directory whose SHA256SUMS lists every file by bare name, manifest included", () => {
    const dir = scratch();
    const { manifest, sums } = writeEvidenceDir(dir, {
      files,
      repository: "acme/platform",
      commit: COMMIT,
      workflowRunId: "1234567890",
      runId: "run-1",
      createdAt: "2026-11-28T10:00:00.000Z",
    });

    expect(readdirSync(dir).sort()).toEqual([
      "SHA256SUMS",
      "a-notes.md",
      "b-report.json",
      "manifest.json",
    ]);
    const manifestText = readFileSync(join(dir, "manifest.json"), "utf8");
    expect(sums).toBe(readFileSync(join(dir, "SHA256SUMS"), "utf8"));
    // `sha256sum` format: digest, two spaces, bare name, a newline after every line
    expect(sums).toBe(
      [
        `${sha256("# a\n")}  a-notes.md\n`,
        `${sha256('{"b":2}\n')}  b-report.json\n`,
        `${sha256(manifestText)}  manifest.json\n`,
      ].join(""),
    );
    for (const line of sums.trimEnd().split("\n"))
      expect(line).toMatch(/^[0-9a-f]{64} {2}[A-Za-z0-9][A-Za-z0-9._-]*$/);

    expect(JSON.parse(manifestText)).toEqual({
      schema: MANIFEST_SCHEMA,
      kind: "review",
      repository: "acme/platform",
      run_id: "run-1",
      workflow_run_id: "1234567890",
      commit: COMMIT,
      created_at: "2026-11-28T10:00:00.000Z",
      // every SHA256SUMS file but the manifest, with its exact size
      files: [
        { name: "a-notes.md", role: "document", bytes: 4 },
        { name: "b-report.json", role: "evidence", bytes: 8 },
      ],
    });
    expect(manifest.files.map((f) => f.role)).not.toContain("manifest");
  });

  it("gives the run an id of its own when none is named", () => {
    const { manifest } = writeEvidenceDir(scratch(), {
      files,
      repository: "acme/platform",
      commit: COMMIT,
      workflowRunId: "7",
    });
    expect(manifest.run_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(manifest.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
  });

  it.each([
    [{ repository: "not-a-repository" }, "GITHUB_REPOSITORY"],
    [{ commit: "abc" }, "GITHUB_SHA"],
    [{ workflowRunId: "run 1" }, "GITHUB_RUN_ID"],
    [{ runId: "has space" }, "run_id"],
    [{ files: [] }, "no file to sign"],
  ])("refuses what the Cloud would refuse: %j", (override, message) => {
    expect(() =>
      writeEvidenceDir(scratch(), {
        files,
        repository: "acme/platform",
        commit: COMMIT,
        workflowRunId: "7",
        ...override,
      }),
    ).toThrow(message);
  });
});

describe("signSums", () => {
  const sums = `${sha256("x")}  x.json\n`;

  it("writes a v0.3 protobuf-JSON bundle holding a message signature over the exact bytes of SHA256SUMS", async () => {
    const json = await signSums(sums, fakeParts);
    const bundle = JSON.parse(json);

    expect(bundle.mediaType).toBe("application/vnd.dev.sigstore.bundle.v0.3+json");
    expect(bundle.messageSignature.messageDigest).toEqual({
      algorithm: "SHA2_256",
      digest: createHash("sha256").update(sums).digest("base64"),
    });
    expect(bundle.messageSignature.signature).toBe(
      Buffer.from("signature-bytes").toString("base64"),
    );
    // one leaf certificate, as cosign 3 writes it; never an attestation
    expect(bundle.verificationMaterial.certificate.rawBytes).toBe(
      Buffer.from("leaf-certificate").toString("base64"),
    );
    expect(bundle.verificationMaterial.x509CertificateChain).toBeUndefined();
    expect(bundle.verificationMaterial.tlogEntries).toHaveLength(1);
    expect(bundle.dsseEnvelope).toBeUndefined();
    expect(JSON.stringify(bundle)).not.toContain("base64Signature");
  });
});

describe("assertMessageSignatureBundle", () => {
  const sums = `${sha256("x")}  x.json\n`;
  const good = async () => JSON.parse(await signSums(sums, fakeParts));

  it("accepts the bundle signSums writes", async () => {
    const bundle = await good();
    expect(() => assertMessageSignatureBundle(JSON.stringify(bundle), sums)).not.toThrow();
  });

  it("refuses a DSSE attestation, which the Cloud refuses too", async () => {
    const { messageSignature: _dropped, ...rest } = await good();
    const dsse = {
      ...rest,
      dsseEnvelope: {
        payload: "e30=",
        payloadType: "application/vnd.in-toto+json",
        signatures: [],
      },
    };
    expect(() => assertMessageSignatureBundle(JSON.stringify(dsse), sums)).toThrow(/DSSE/);
    // even one that still carries a message signature beside it
    const both = { ...(await good()), dsseEnvelope: {} };
    expect(() => assertMessageSignatureBundle(JSON.stringify(both), sums)).toThrow(/DSSE/);
  });

  it("refuses a log entry with no inclusion proof or no checkpoint", async () => {
    const noProof = await good();
    noProof.verificationMaterial.tlogEntries[0].inclusionProof = undefined;
    expect(() => assertMessageSignatureBundle(JSON.stringify(noProof), sums)).toThrow(
      /inclusion proof/,
    );
    const noCheckpoint = await good();
    delete noCheckpoint.verificationMaterial.tlogEntries[0].inclusionProof.checkpoint;
    expect(() => assertMessageSignatureBundle(JSON.stringify(noCheckpoint), sums)).toThrow(
      /checkpoint/,
    );
  });

  it("refuses a bundle sigstore's own validation refuses", async () => {
    const bad = await good();
    bad.messageSignature.signature = "";
    expect(() => assertMessageSignatureBundle(JSON.stringify(bad), sums)).toThrow();
  });

  it("refuses the legacy cosign 2 format, an old media type, a wrong digest and a bundle nothing logged", async () => {
    const legacy = { base64Signature: "AAAA", cert: "BBBB", rekorBundle: {} };
    expect(() => assertMessageSignatureBundle(JSON.stringify(legacy), sums)).toThrow(/v0\.3/);
    const old = {
      ...(await good()),
      mediaType: "application/vnd.dev.sigstore.bundle+json;version=0.2",
    };
    expect(() => assertMessageSignatureBundle(JSON.stringify(old), sums)).toThrow(/v0\.3/);
    const bundle = await good();
    expect(() => assertMessageSignatureBundle(JSON.stringify(bundle), `${sums}tampered\n`)).toThrow(
      /digest/,
    );
    const unlogged = await good();
    unlogged.verificationMaterial.tlogEntries = [];
    expect(() => assertMessageSignatureBundle(JSON.stringify(unlogged), sums)).toThrow(
      /transparency-log/,
    );
    expect(() => assertMessageSignatureBundle("not json", sums)).toThrow(/not JSON/);
  });
});
