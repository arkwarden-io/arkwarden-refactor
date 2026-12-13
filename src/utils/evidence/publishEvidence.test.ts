import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { setOidcTokenFetcher } from "@arkwarden/attest/keylessOidc";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const logged: string[] = [];
const warnings: string[] = [];
const masked: string[] = [];
vi.mock("#app/utils/cli", () => ({
  log: {
    info: (...args: unknown[]) => logged.push(args.join(" ")),
    warning: (...args: unknown[]) => warnings.push(args.join(" ")),
    debug: (...args: unknown[]) => logged.push(args.join(" ")),
  },
}));
// The real module around the one override: this test's import graph reaches the scan index,
// which loads the logger that the retries report through.
vi.mock("@actions/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@actions/core")>()),
  setSecret: (value: string) => masked.push(value),
}));

import { gitBlobId } from "#app/mcp/terraform/emittedArtefacts";
import type { ToolState } from "#app/toolState";
import { fakeParts } from "#app/utils/evidence/__fixtures__/fakeSigning";
import { publishSignedEvidence } from "#app/utils/evidence/publishEvidence";
import { signSums } from "#app/utils/evidence/signedEvidence";

const RUN_TOKEN = "akw_run_token_that_must_stay_out_of_every_log";
const URL_SECRET = "signed-url-secret-that-must-stay-out-of-every-log";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const sign = (sums: string) => signSums(sums, fakeParts);

interface Seen {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

/** A stand-in for the Cloud and for the Storage its signed URLs point at. */
class Stub {
  seen: Seen[] = [];
  /** answers to POST /api/v1/evidence, in order; the last one repeats */
  evidence: (() => { status: number; body: unknown })[] = [];
  /** the status of each PUT by file name; 200 when absent */
  puts: Record<string, number> = {};
  complete: () => { status: number; body: unknown } = () => ({
    status: 200,
    body: { id: "bundle-1", status: "complete", expires_at: "2027-11-28T00:00:00Z" },
  });
  server: Server;
  origin = "";

  constructor() {
    this.server = createServer((req, res) => this.handle(req, res));
  }

  async start() {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop() {
    await new Promise((resolve) => this.server.close(resolve));
  }

  reset() {
    this.seen = [];
    this.puts = {};
    this.evidence = [() => this.pending()];
    this.complete = () => ({
      status: 200,
      body: { id: "bundle-1", status: "complete", expires_at: "2027-11-28T00:00:00Z" },
    });
  }

  /** the 201 answer: one signed URL for every file the SHA256SUMS lists */
  pending = () => {
    const request = this.seen.filter((s) => s.path === "/api/v1/evidence").at(-1);
    const sums = JSON.parse(gunzipSync(request?.body ?? Buffer.alloc(0)).toString("utf8"))
      .sums as string;
    const names = sums
      .split("\n")
      .filter(Boolean)
      .map((l) => l.slice(66));
    return {
      status: 201,
      body: {
        id: "bundle-1",
        status: "pending",
        uploads: names.map((name) => ({
          name,
          method: "PUT",
          url: `${this.origin}/storage/${name}?token=${URL_SECRET}`,
          content_type: name.endsWith(".md") ? "text/markdown" : "application/json",
          bytes: 1,
        })),
        complete_path: "/api/v1/evidence/bundle-1/complete",
      },
    };
  };

  private handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", this.origin);
      this.seen.push({
        method: req.method ?? "",
        path: url.pathname,
        headers: req.headers,
        body: Buffer.concat(chunks),
      });
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === "/api/v1/evidence") {
        const index = Math.min(
          this.seen.filter((s) => s.path === url.pathname).length - 1,
          this.evidence.length - 1,
        );
        const answer = (this.evidence[index] ?? this.pending)();
        return send(answer.status, answer.body);
      }
      if (url.pathname.startsWith("/storage/")) {
        const name = url.pathname.slice("/storage/".length);
        return send(this.puts[name] ?? 200, {});
      }
      if (url.pathname === "/api/v1/evidence/bundle-1/complete") {
        const answer = this.complete();
        return send(answer.status, answer.body);
      }
      return send(404, {});
    });
  }
}

const stub = new Stub();
beforeAll(() => stub.start());
afterAll(() => stub.stop());

let workspace: string;
let runner: string;
const env = { ...process.env };

function toolState(files: Record<string, string>): ToolState {
  const emittedArtefacts: Record<string, string[]> = {};
  for (const [name, text] of Object.entries(files)) {
    const path = join(workspace, name);
    writeFileSync(path, text);
    emittedArtefacts[path] = [gitBlobId(text)];
  }
  return { scanSession: { emittedArtefacts } } as unknown as ToolState;
}

const REPORT = '{"posture":"ok"}\n';
const NOTES = "# notes\n";
const publish = (state: ToolState, apiToken: string | undefined = RUN_TOKEN) =>
  publishSignedEvidence({ toolState: state, apiToken, sign, retryDelaysMs: [0, 0] });
const posts = () => stub.seen.filter((s) => s.method === "POST" && s.path === "/api/v1/evidence");
const puts = () => stub.seen.filter((s) => s.method === "PUT");

beforeEach(() => {
  stub.reset();
  logged.length = 0;
  warnings.length = 0;
  masked.length = 0;
  workspace = mkdtempSync(join(tmpdir(), "arkwarden-publish-ws-"));
  runner = mkdtempSync(join(tmpdir(), "arkwarden-publish-runner-"));
  process.env.API_URL = stub.origin;
  process.env.ARKWARDEN_KEYLESS_SIGNING = "true";
  process.env.RUNNER_TEMP = runner;
  process.env.GITHUB_REPOSITORY = "acme/platform";
  process.env.GITHUB_SHA = COMMIT;
  process.env.GITHUB_RUN_ID = "4242";
  process.env.GITHUB_RUN_ATTEMPT = "2";
  setOidcTokenFetcher(async () => "oidc-token");
});

afterEach(() => {
  setOidcTokenFetcher(undefined);
  process.env = { ...env };
});

describe("publishSignedEvidence", () => {
  it("signs what each push was confirmed with, even when no emit tool wrote a file", async () => {
    const confirmation = {
      outcome: "accepted",
      digest: `sha256:${"a".repeat(64)}`,
      client: "claude-code",
      at: "2026-12-05T10:00:00.000Z",
      target: "origin/fix/s3",
      commit: COMMIT,
      action: "accept",
    };
    const state = { pushConfirmations: [confirmation] } as unknown as ToolState;
    expect(await publish(state)).toBe("complete");

    const body = JSON.parse(gunzipSync(posts()[0]?.body ?? Buffer.alloc(0)).toString("utf8"));
    expect(JSON.parse(body.manifest).files).toEqual([
      expect.objectContaining({ name: "arkwarden-push-confirmations.json", role: "document" }),
    ]);
    expect(body.sums).toContain("  arkwarden-push-confirmations.json\n");
    const stored = JSON.parse(
      puts()
        .find((p) => p.path === "/storage/arkwarden-push-confirmations.json")
        ?.body.toString("utf8") ?? "null",
    );
    expect(stored).toEqual({
      schema: "arkwarden/push-confirmations/v1",
      confirmations: [confirmation],
    });
  });

  it("signs the emitted files and uploads the bundle: POST, a PUT per file, complete", async () => {
    const outcome = await publish(
      toolState({ "arkwarden-evidence.json": REPORT, "notes.md": NOTES }),
    );
    expect(outcome).toBe("complete");

    const [post] = posts();
    expect(post?.headers.authorization).toBe(`Bearer ${RUN_TOKEN}`);
    expect(post?.headers["content-encoding"]).toBe("gzip");
    expect(post?.headers["content-type"]).toBe("application/json");
    const body = JSON.parse(gunzipSync(post?.body ?? Buffer.alloc(0)).toString("utf8"));
    expect(Object.keys(body).sort()).toEqual(["bundle", "manifest", "sums"]);
    // the bundle is the message signature over the exact text of sums, the manifest a string
    expect(body.bundle.messageSignature).toBeDefined();
    expect(body.bundle.dsseEnvelope).toBeUndefined();
    expect(typeof body.manifest).toBe("string");
    const manifest = JSON.parse(body.manifest);
    expect(manifest).toMatchObject({
      schema: "arkwarden/evidence-manifest/v1",
      kind: "review",
      repository: "acme/platform",
      workflow_run_id: "4242",
      commit: COMMIT,
      files: [
        { name: "arkwarden-evidence.json", role: "evidence", bytes: REPORT.length },
        { name: "notes.md", role: "document", bytes: NOTES.length },
      ],
    });
    expect(body.sums).toContain("  manifest.json\n");
    // the key names the run, the workflow run and its attempt: a re-run is other evidence
    expect(post?.headers["idempotency-key"]).toBe(`${manifest.run_id}:evidence:4242:2`);

    // every listed file, manifest included, with the content type the answer named
    expect(
      puts()
        .map((p) => p.path)
        .sort(),
    ).toEqual(["/storage/arkwarden-evidence.json", "/storage/manifest.json", "/storage/notes.md"]);
    const byName = Object.fromEntries(puts().map((p) => [p.path.slice(9), p]));
    expect(byName["arkwarden-evidence.json"]?.body.toString()).toBe(REPORT);
    expect(byName["notes.md"]?.headers["content-type"]).toBe("text/markdown");
    expect(byName["manifest.json"]?.body.toString()).toBe(body.manifest);
    // the run token goes to the Cloud only, never to a signed URL
    for (const put of puts()) expect(put.headers.authorization).toBeUndefined();
    const complete = stub.seen.at(-1);
    expect(complete?.path).toBe("/api/v1/evidence/bundle-1/complete");
    expect(complete?.headers.authorization).toBe(`Bearer ${RUN_TOKEN}`);
    expect(complete?.body.length).toBe(0);
    expect(logged.join("\n")).toContain(
      "uploaded the signed evidence (3 files, kept until 2027-11-28T00:00:00Z)",
    );
    // the bundle directory does not outlive the step
    expect(readdirSync(runner)).toEqual([]);
  });

  it("masks the signed URLs and prints neither them nor the run token", async () => {
    await publish(toolState({ "arkwarden-evidence.json": REPORT }));
    expect(masked.length).toBeGreaterThan(0);
    for (const value of masked) expect(value).toContain(URL_SECRET);
    for (const line of [...logged, ...warnings]) {
      expect(line).not.toContain(RUN_TOKEN);
      expect(line).not.toContain(URL_SECRET);
    }
  });

  it("keeps a failure's own words out of the log: the URL is not echoed", async () => {
    stub.puts["arkwarden-evidence.json"] = 403;
    expect(await publish(toolState({ "arkwarden-evidence.json": REPORT }))).toBe("refused");
    expect(warnings.join("\n")).toContain("sending arkwarden-evidence.json failed (HTTP 403)");
    for (const line of [...logged, ...warnings]) expect(line).not.toContain(URL_SECRET);
  });

  it("answers a plan with no hosted evidence with a notice, not a warning", async () => {
    stub.evidence = [() => ({ status: 402, body: { error: "evidence_requires_plan" } })];
    const outcome = await publish(toolState({ "arkwarden-evidence.json": REPORT }));
    expect(outcome).toBe("requires-plan");
    expect(warnings).toEqual([]);
    expect(logged.join("\n")).toContain("evidence_requires_plan");
    expect(puts()).toEqual([]);
  });

  it("warns, naming the Cloud's reason, when it refuses the bundle", async () => {
    stub.evidence = [
      () => ({
        status: 422,
        body: { error: "signer_repository_mismatch", message: "not this repository" },
      }),
    ];
    expect(await publish(toolState({ "arkwarden-evidence.json": REPORT }))).toBe("refused");
    expect(warnings.join("\n")).toContain("signer_repository_mismatch not this repository");
    expect(puts()).toEqual([]);
  });

  it("warns with each problem when completion is refused (422)", async () => {
    stub.complete = () => ({
      status: 422,
      body: {
        error: "evidence_bundle_refused",
        problems: [
          { name: "arkwarden-evidence.json", reason: "digest_mismatch" },
          { name: "notes.md", reason: "missing" },
        ],
      },
    });
    expect(await publish(toolState({ "arkwarden-evidence.json": REPORT }))).toBe("refused");
    expect(warnings.join("\n")).toContain(
      "arkwarden-evidence.json: digest_mismatch, notes.md: missing",
    );
  });

  it("sends nothing again for a replay the Cloud already holds complete (200)", async () => {
    stub.evidence = [
      () => ({
        status: 200,
        body: { id: "bundle-1", status: "complete", expires_at: "2027-11-28T00:00:00Z" },
      }),
    ];
    expect(await publish(toolState({ "arkwarden-evidence.json": REPORT }))).toBe(
      "already-complete",
    );
    expect(puts()).toEqual([]);
    expect(stub.seen.some((s) => s.path.endsWith("/complete"))).toBe(false);
  });

  it("takes a 409 from Storage as the file from an earlier try, and goes on to complete", async () => {
    stub.puts["arkwarden-evidence.json"] = 409;
    expect(await publish(toolState({ "arkwarden-evidence.json": REPORT }))).toBe("complete");
  });

  it("retries a 503 with the same key, and a 5xx on the completion", async () => {
    let completions = 0;
    stub.evidence = [
      () => ({ status: 503, body: { error: "trust_root_unavailable" } }),
      () => stub.pending(),
    ];
    stub.complete = () =>
      ++completions === 1
        ? { status: 503, body: { error: "evidence_storage_unavailable" } }
        : { status: 200, body: { id: "bundle-1", status: "complete" } };
    expect(await publish(toolState({ "arkwarden-evidence.json": REPORT }))).toBe("complete");
    expect(posts()).toHaveLength(2);
    expect(posts()[0]?.headers["idempotency-key"]).toBe(posts()[1]?.headers["idempotency-key"]);
    expect(completions).toBe(2);
  });

  it("does not retry a 4xx", async () => {
    // a 4xx is the Cloud's considered answer: sent once
    stub.evidence = [() => ({ status: 409, body: { error: "idempotency_key_reused" } })];
    expect(await publish(toolState({ "arkwarden-evidence.json": REPORT }))).toBe("refused");
    expect(posts()).toHaveLength(1);
    expect(warnings.join("\n")).toContain("idempotency_key_reused");
  });

  it("refuses an answer that points a PUT at a file that is not in the bundle", async () => {
    stub.evidence = [
      () => ({
        status: 201,
        body: {
          id: "bundle-1",
          status: "pending",
          uploads: [
            {
              name: "../../etc/passwd",
              method: "PUT",
              url: `${stub.origin}/x`,
              content_type: "text/plain",
            },
          ],
          complete_path: "/api/v1/evidence/bundle-1/complete",
        },
      }),
    ];
    expect(await publish(toolState({ "arkwarden-evidence.json": REPORT }))).toBe("refused");
    expect(puts()).toEqual([]);
    expect(warnings.join("\n")).toContain("stopping before the files are sent");
  });

  it("refuses a signed URL that is not https (other than this machine)", async () => {
    stub.evidence = [
      () => ({
        status: 201,
        body: {
          id: "bundle-1",
          status: "pending",
          uploads: [
            {
              name: "manifest.json",
              method: "PUT",
              url: "http://storage.example/x",
              content_type: "application/json",
            },
          ],
          complete_path: "/api/v1/evidence/bundle-1/complete",
        },
      }),
    ];
    expect(await publish(toolState({ "arkwarden-evidence.json": REPORT }))).toBe("refused");
    expect(puts()).toEqual([]);
  });

  it("never throws when the Cloud cannot be reached", async () => {
    process.env.API_URL = "http://127.0.0.1:9";
    expect(await publish(toolState({ "arkwarden-evidence.json": REPORT }))).toBe("refused");
    expect(warnings.join("\n")).toContain("signed evidence not uploaded");
  });

  it("warns, and uploads nothing, when signing fails", async () => {
    const outcome = await publishSignedEvidence({
      toolState: toolState({ "arkwarden-evidence.json": REPORT }),
      apiToken: RUN_TOKEN,
      sign: async () => {
        throw new Error("fulcio said no");
      },
      retryDelaysMs: [0],
    });
    expect(outcome).toBeUndefined();
    expect(warnings.join("\n")).toContain("fulcio said no");
    expect(posts()).toEqual([]);
    expect(readdirSync(runner)).toEqual([]);
  });

  it("refuses a signature that is not a message signature over this SHA256SUMS", async () => {
    const outcome = await publishSignedEvidence({
      toolState: toolState({ "arkwarden-evidence.json": REPORT }),
      apiToken: RUN_TOKEN,
      sign: async () => JSON.stringify({ mediaType: "x", dsseEnvelope: {} }),
      retryDelaysMs: [0],
    });
    expect(outcome).toBeUndefined();
    expect(warnings.join("\n")).toMatch(/v0\.3|DSSE/);
    expect(posts()).toEqual([]);
  });

  it("leaves out a file the agent edited after the tool wrote it", async () => {
    const state = toolState({ "arkwarden-evidence.json": REPORT, "notes.md": NOTES });
    writeFileSync(join(workspace, "notes.md"), "# edited by the agent\n");
    expect(await publish(state)).toBe("complete");
    expect(puts().map((p) => p.path)).not.toContain("/storage/notes.md");
    expect(warnings.join("\n")).toContain("notes.md: no longer what the emit tool wrote");
  });

  describe("does nothing, quietly, when it is not asked or cannot", () => {
    it("without the opt-in", async () => {
      delete process.env.ARKWARDEN_KEYLESS_SIGNING;
      expect(await publish(toolState({ "arkwarden-evidence.json": REPORT }))).toBeUndefined();
      expect(posts()).toEqual([]);
      expect(warnings).toEqual([]);
      expect(logged.join("\n")).toContain("ARKWARDEN_KEYLESS_SIGNING=true");
    });

    it("without a run token or a configured Cloud", async () => {
      expect(
        await publishSignedEvidence({
          toolState: toolState({ "arkwarden-evidence.json": REPORT }),
          apiToken: undefined,
          sign,
        }),
      ).toBeUndefined();
      delete process.env.API_URL;
      expect(await publish(toolState({ "arkwarden-evidence.json": REPORT }))).toBeUndefined();
      expect(posts()).toEqual([]);
    });

    it("when no emit tool ran", async () => {
      expect(await publish({} as unknown as ToolState)).toBeUndefined();
      expect(posts()).toEqual([]);
    });

    it("with a warning, when the job holds no OIDC identity", async () => {
      setOidcTokenFetcher(undefined);
      expect(await publish(toolState({ "arkwarden-evidence.json": REPORT }))).toBeUndefined();
      expect(warnings.join("\n")).toContain("id-token: write");
      expect(posts()).toEqual([]);
    });
  });

  it("leaves no directory behind", async () => {
    await publish(toolState({ "arkwarden-evidence.json": REPORT }));
    expect(existsSync(runner) && readdirSync(runner)).toEqual([]);
    expect(readFileSync(join(workspace, "arkwarden-evidence.json"), "utf8")).toBe(REPORT);
  });

  describe("signed URLs are the Cloud's word, not ours", () => {
    const answerWith = (upload: Record<string, unknown>) => () => ({
      status: 201,
      body: {
        id: "bundle-1",
        status: "pending",
        uploads: [
          {
            name: "arkwarden-evidence.json",
            method: "PUT",
            content_type: "application/json",
            ...upload,
          },
        ],
        complete_path: "/api/v1/evidence/bundle-1/complete",
      },
    });
    const refusedBeforeSending = async () => {
      expect(await publish(toolState({ "arkwarden-evidence.json": REPORT }))).toBe("refused");
      expect(puts()).toEqual([]);
      expect(warnings.join("\n")).toContain("stopping before the files are sent");
    };

    it("refuses a host that is not a storage host", async () => {
      stub.evidence = [answerWith({ url: "https://internal.example/x?token=t" })];
      await refusedBeforeSending();
    });

    it("refuses user info in the URL", async () => {
      stub.evidence = [
        answerWith({
          url: `http://user:pw@127.0.0.1:${new URL(stub.origin).port}/storage/arkwarden-evidence.json`,
        }),
      ];
      await refusedBeforeSending();
    });

    it("refuses a content type that is not the one the file's extension calls for", async () => {
      stub.evidence = [
        answerWith({
          url: `${stub.origin}/storage/arkwarden-evidence.json`,
          content_type: "text/html",
        }),
      ];
      await refusedBeforeSending();
    });

    it("follows a host the operator configured, by suffix, and no other", async () => {
      process.env.EVIDENCE_STORAGE_HOSTS = ".storage.invalid";
      stub.evidence = [answerWith({ url: "https://bucket.storage.invalid/x?token=t" })];
      // past the check: it is the (unresolvable) host that fails the PUT
      expect(await publish(toolState({ "arkwarden-evidence.json": REPORT }))).toBe("refused");
      expect(warnings.join("\n")).toContain("sending arkwarden-evidence.json failed");
      warnings.length = 0;
      stub.evidence = [answerWith({ url: "https://bucket.other.invalid/x?token=t" })];
      await refusedBeforeSending();
    });

    it("does not follow a redirect from a storage host", async () => {
      stub.puts["arkwarden-evidence.json"] = 307;
      expect(await publish(toolState({ "arkwarden-evidence.json": REPORT }))).toBe("refused");
      expect(warnings.join("\n")).toContain("(HTTP 307)");
    });
  });

  it("sends a file only as SHA256SUMS lists it", async () => {
    const outcome = await publishSignedEvidence({
      toolState: toolState({ "arkwarden-evidence.json": REPORT }),
      apiToken: RUN_TOKEN,
      sign: async (sums) => {
        const dir = join(runner, readdirSync(runner)[0] ?? "");
        writeFileSync(join(dir, "arkwarden-evidence.json"), "changed after it was listed");
        return signSums(sums, fakeParts);
      },
      retryDelaysMs: [0],
    });
    expect(outcome).toBe("refused");
    expect(warnings.join("\n")).toContain("is not what SHA256SUMS lists");
    expect(puts()).toEqual([]);
  });

  it("gives up at its deadline", async () => {
    const outcome = await publishSignedEvidence({
      toolState: toolState({ "arkwarden-evidence.json": REPORT }),
      apiToken: RUN_TOKEN,
      sign,
      retryDelaysMs: [0],
      deadlineMs: 0,
    });
    expect(outcome).toBe("refused");
    expect(warnings.join("\n")).toContain("past its deadline");
    expect(posts()).toEqual([]);
  });

  it("says what is wrong, at once, when the Cloud's host is not allowed", async () => {
    process.env.API_URL = "https://not-the-cloud.example";
    expect(await publish(toolState({ "arkwarden-evidence.json": REPORT }))).toBe("refused");
    expect(warnings.join("\n")).toContain("not allowed");
  });

  it("cannot be made to log a line of its own by what the Cloud says", async () => {
    stub.evidence = [
      () => ({
        status: 422,
        body: { error: "bad", message: "x\n::error::injected\r\n::add-mask::y" },
      }),
    ];
    await publish(toolState({ "arkwarden-evidence.json": REPORT }));
    expect(warnings.join("\n")).toContain("::error::injected");
    for (const line of warnings) expect(line).not.toMatch(/[\n\r]/);
    warnings.length = 0;
    stub.evidence = [() => stub.pending()];
    stub.complete = () => ({
      status: 200,
      body: { id: "bundle-1", status: "complete", expires_at: "2027\n::error::x" },
    });
    await publish(toolState({ "arkwarden-evidence.json": REPORT }));
    for (const line of logged) expect(line).not.toMatch(/\n::/);
  });

  it("names the same run in every publish of this process", async () => {
    await publish(toolState({ "arkwarden-evidence.json": REPORT }));
    await publish(toolState({ "arkwarden-evidence.json": REPORT }));
    const keys = posts().map((p) => p.headers["idempotency-key"]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });
});
