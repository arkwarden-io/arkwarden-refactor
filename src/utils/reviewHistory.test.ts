// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveGit } from "@arkwarden/ci/gitAuth";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyReviewEntry, runReviewWithoutAgent } from "#app/phases/reviewEntry";
import { parseToolSelection } from "#app/scan/index";
import type { ToolState } from "#app/toolState";
import type { ResolvedPayload } from "#app/utils/config/payload";
import { pathWithout } from "../../test/pathWithout.ts";

/**
 * A shallow checkout with no stored credential against a private repository: a real git server over
 * HTTPS that answers only a request carrying the token. Only betterleaks is a stand-in.
 */

const writeSummary = vi.hoisted(() => vi.fn(async (_text: string) => {}));
vi.mock("#app/utils/cli", async (original) => ({ ...(await original<object>()), writeSummary }));
const written = () => writeSummary.mock.calls.map(([text]) => text).join("\n");

const TOKEN = ["ghs", "historyfetchfixture0000"].join("_");
const AUTHORIZATION = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;

const root = mkdtempSync(join(tmpdir(), "arkwarden-history-"));
const ca = join(root, "server.crt");
let server: Server;
let origin = "";
let authorized = 0;

beforeAll(async () => {
  resolveGit();
  const key = join(root, "server.key");
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1"],
      ...["-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", ca],
    ],
    { stdio: "ignore" },
  );
  const backend = join(
    execFileSync("git", ["--exec-path"], { encoding: "utf-8" }).trim(),
    "git-http-backend",
  );
  server = createServer({ key: readFileSync(key), cert: readFileSync(ca) }, (req, res) => {
    if (req.headers.authorization !== AUTHORIZATION) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' }).end();
      return;
    }
    authorized++;
    const url = new URL(req.url ?? "/", "https://127.0.0.1");
    const child = spawn(backend, [], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
        GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
        REMOTE_USER: "x-access-token",
      },
    });
    req.pipe(child.stdin);
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("close", () => {
      const out = Buffer.concat(chunks);
      const end = out.indexOf("\r\n\r\n");
      let status = 200;
      for (const line of out.subarray(0, end).toString().split("\r\n")) {
        const [name = "", ...rest] = line.split(": ");
        if (name === "Status") status = Number.parseInt(rest.join(": "), 10);
        else res.setHeader(name, rest.join(": "));
      }
      res.writeHead(status).end(out.subarray(end + 4));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
});

let outputs = "";
let run = "";
beforeEach(() => {
  run = mkdtempSync(join(root, "run-"));
  outputs = join(run, "outputs");
  writeFileSync(outputs, "");
  writeSummary.mockClear();
  authorized = 0;
  vi.stubEnv("GITHUB_OUTPUT", outputs);
  vi.stubEnv("GITHUB_BASE_REF", "");
  vi.stubEnv("GITHUB_EVENT_NAME", "push");
  vi.stubEnv("GITHUB_EVENT_PATH", "");
  vi.stubEnv("GITHUB_WORKSPACE", run);
  vi.stubEnv("RUNNER_TEMP", run);
  vi.stubEnv("ARKWARDEN_TEMP_DIR", run);
  vi.stubEnv("GITHUB_SERVER_URL", origin);
  vi.stubEnv("GIT_SSL_CAINFO", ca);
  vi.stubEnv("NO_PROXY", "127.0.0.1");
  vi.stubEnv("no_proxy", "127.0.0.1");
  vi.stubEnv("INPUT_TOKEN", TOKEN);
});
afterEach(() => vi.unstubAllEnvs());

/** a stand-in betterleaks that records its environment and reports one leak in `app.env` */
function betterleaks(): string {
  const bin = join(run, "bin");
  const seen = join(run, "scanner-env");
  mkdirSync(bin);
  const report = JSON.stringify({
    findings: [{ rule_id: "generic-api-key", location: { path: "app.env", start_line: 1 } }],
    scan: { state: "complete" },
  });
  writeFileSync(
    join(bin, "betterleaks"),
    `#!/bin/sh\nenv > '${seen}'\nwhile [ "$1" != "-o" ]; do shift; done\ncat > "$2" <<'JSON'\n${report}\nJSON\n`,
  );
  chmodSync(join(bin, "betterleaks"), 0o755);
  vi.stubEnv("PATH", `${bin}:${pathWithout("betterleaks")}`);
  return seen;
}

/**
 * A repository on the server with a pull request of `files` over two commits, and the checkout
 * actions/checkout makes of its merge ref: `depth` commits, no credential left behind.
 */
function pullRequest(files: Record<string, string>, depth = 2) {
  const source = join(run, "source");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd,
      encoding: "utf-8",
    }).trim();
  const commit = (tree: Record<string, string>) => {
    for (const [path, content] of Object.entries(tree)) {
      mkdirSync(dirname(join(source, path)), { recursive: true });
      writeFileSync(join(source, path), content);
    }
    git(source, "add", "-A");
    git(source, "commit", "-q", "-m", "c");
    return git(source, "rev-parse", "HEAD");
  };
  mkdirSync(source);
  git(source, "init", "-q", "-b", "main");
  // in a directory of its own: a file at the root is then not one it may read
  commit({ "infra/main.tf": "terraform {}\n" });
  const baseSha = commit({ "notes.md": "base\n" });
  git(source, "checkout", "-q", "-b", "change");
  commit(files);
  const headSha = commit({ "more.md": "second\n" });
  git(source, "checkout", "-q", "--detach", baseSha);
  git(source, "merge", "-q", "--no-ff", "-m", "merge", headSha);
  git(source, "update-ref", "refs/pull/1/merge", "HEAD");

  const name = `${run.slice(root.length + 1)}.git`;
  const bare = join(root, name);
  git(root, "clone", "-q", "--mirror", source, bare);
  git(bare, "config", "uploadpack.allowReachableSHA1InWant", "true");

  const cwd = join(run, "checkout");
  git(run, "init", "-q", cwd);
  git(cwd, "remote", "add", "origin", `file://${bare}`);
  git(cwd, "fetch", "-q", `--depth=${depth}`, "origin", "refs/pull/1/merge");
  git(cwd, "checkout", "-q", "--detach", "FETCH_HEAD");
  git(cwd, "remote", "set-url", "origin", `${origin}/${name}`);
  return { cwd, baseSha, headSha };
}

async function review(change: ReturnType<typeof pullRequest>, fork = false) {
  const payload = {
    mode: "TerraformCodeReview",
    cwd: change.cwd,
    pullRequest: {
      number: 1,
      action: "opened",
      draft: false,
      fork,
      baseSha: change.baseSha,
      headSha: change.headSha,
      baseRef: "main",
    },
    toolsEnabled: parseToolSelection("+betterleaks"),
  } as unknown as ResolvedPayload;
  const entry = classifyReviewEntry(payload);
  if (entry.kind !== "skip" && entry.kind !== "scan-only") throw new Error(`got ${entry.kind}`);
  const toolState = { findingDetails: "all" } as ToolState;
  return await runReviewWithoutAgent(entry, { payload, toolState });
}

const output = (name: string) =>
  new RegExp(`^${name}<<(\\S+)\\n([\\s\\S]*?)\\n\\1$`, "m").exec(
    readFileSync(outputs, "utf-8"),
  )?.[2];

/** the token is left nowhere: not in the repository, not where a scanner reads, no script behind */
function expectNoTrace(cwd: string, scannerEnv: string): void {
  expect(readFileSync(join(cwd, ".git", "config"), "utf-8")).not.toContain(TOKEN);
  const env = readFileSync(scannerEnv, "utf-8");
  expect(env).not.toContain("GIT_ASKPASS");
  expect(env).not.toContain(TOKEN);
  expect(readdirSync(run).filter((name) => name.startsWith("askpass-"))).toEqual([]);
}

describe("a shallow checkout with no stored credential", { timeout: 60_000 }, () => {
  it.each([2, 1])("scans a pull request with no Terraform at fetch-depth %i", async (depth) => {
    const scannerEnv = betterleaks();
    const change = pullRequest({ "app.env": "VALUE=placeholder\n" }, depth);
    // at depth 1 the base is absent, so the change cannot be told from a Terraform one
    await review(change, depth === 1);
    expect(authorized).toBeGreaterThan(0);
    expect(output("findings-gate")).toBe("fail");
    expect(written()).toContain("app.env:1");
    expectNoTrace(change.cwd, scannerEnv);
  });

  it("scans a fork's Terraform pull request", async () => {
    const scannerEnv = betterleaks();
    const change = pullRequest({ "app.env": "VALUE=placeholder\n", "extra.tf": "locals {}\n" });
    await review(change, true);
    expect(authorized).toBeGreaterThan(0);
    expect(written()).toContain("app.env:1");
    expect(output("findings-gate")).toBe("fail");
    expectNoTrace(change.cwd, scannerEnv);
  });

  it("stays inconclusive and says what to do when the token is refused", async () => {
    const scannerEnv = betterleaks();
    const change = pullRequest({ "app.env": "VALUE=placeholder\n" });
    vi.stubEnv("INPUT_TOKEN", ["ghs", "refused"].join("_"));
    await review(change);
    expect(output("findings-gate")).toBe("inconclusive");
    expect(written()).toContain("Secrets were not scanned.");
    expect(written()).toContain("fetch-depth: 0");
    expect(existsSync(scannerEnv)).toBe(false);
  });
});
