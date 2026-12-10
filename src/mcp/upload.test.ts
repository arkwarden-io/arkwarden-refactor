import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudToolContext } from "#app/mcp/capabilityContext";
import { UploadFileTool } from "#app/mcp/upload";
import { cloudRequest } from "#app/utils/cloud/cloudClient";
import { MODULE_FETCH_CRED_SUBDIR } from "#app/utils/setup/moduleFetch";

vi.mock("#app/utils/cloud/cloudClient", () => ({ cloudRequest: vi.fn() }));
vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), warning: vi.fn(), debug: vi.fn(), error: vi.fn() },
  formatJsonValue: (value: unknown) => JSON.stringify(value),
}));

/**
 * `upload_file` hands back a PERMANENT PUBLIC URL, which makes an unconstrained
 * read a one-shot exfiltration primitive under prompt injection (auth.json, a
 * materialised cloud credential, $GITHUB_EVENT_PATH). The path guard is the
 * whole security story of the tool and it sat at 8% coverage: every refusal
 * below is a file an injected agent would ask for first.
 */
const signed = vi.mocked(cloudRequest);
const realFetch = globalThis.fetch;

let work: string;
let repo: string;
const origWorkspace = process.env.GITHUB_WORKSPACE;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "arkwarden-upload-"));
  repo = join(work, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(repo, "main.tf"), "resource {}");
  writeFileSync(join(repo, ".git", "config"), "[core]");
  process.env.GITHUB_WORKSPACE = repo;
  signed.mockReset();
  signed.mockResolvedValue({
    ok: true,
    json: async () => ({
      uploadUrl: "https://abc.supabase.co/storage/v1/object/upload/sign/f",
      publicUrl: "https://cdn.example/f/main.tf",
      contentDisposition: 'attachment; filename="main.tf"',
    }),
  } as unknown as Response);
  globalThis.fetch = vi.fn(
    async () => new Response("", { status: 200 }),
  ) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  if (origWorkspace === undefined) delete process.env.GITHUB_WORKSPACE;
  else process.env.GITHUB_WORKSPACE = origWorkspace;
  rmSync(work, { recursive: true, force: true });
});

async function run(path: string) {
  const tool = UploadFileTool({ apiToken: "tok" } as unknown as CloudToolContext) as unknown as {
    execute: (p: { path: string }) => Promise<{ content: [{ text: string }]; isError?: boolean }>;
  };
  const r = await tool.execute({ path });
  return { text: r.content[0].text, isError: r.isError === true };
}

describe("upload_file — the path guard", () => {
  it("uploads a file inside the repo working tree", async () => {
    const r = await run(join(repo, "main.tf"));
    expect(r.isError).toBe(false);
    expect(r.text).toContain("https://cdn.example/f/main.tf");
    expect(signed).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/api/upload/signed-url",
        method: "POST",
        credential: "tok",
        json: { filename: "main.tf", contentType: "application/octet-stream", contentLength: 11 },
      }),
    );
  });

  it("uploads a file from the OS temp dir (where agents scratch screenshots)", async () => {
    const scratch = join(work, "shot.txt");
    writeFileSync(scratch, "x");
    expect((await run(scratch)).isError).toBe(false);
  });

  it("refuses a file outside both the repo and the temp dir", async () => {
    const r = await run(join(process.cwd(), "package.json"));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(
      /refusing to read .* only files inside the repo working tree or the temp dir/,
    );
    expect(signed).not.toHaveBeenCalled();
  });

  it("refuses anything under .git", async () => {
    const r = await run(join(repo, ".git", "config"));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/refusing to read from the \.git directory/);
  });

  it("refuses the run credentials directory even though it lives in the temp dir", async () => {
    const credDir = join(work, MODULE_FETCH_CRED_SUBDIR);
    mkdirSync(credDir);
    writeFileSync(join(credDir, "module_fetch_key"), "-----BEGIN OPENSSH PRIVATE KEY-----");
    const r = await run(join(credDir, "module_fetch_key"));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/refusing to read from the run credentials directory/);
    expect(signed).not.toHaveBeenCalled();
  });

  it("refuses a file that does not exist rather than guessing", async () => {
    const r = await run(join(repo, "missing.tf"));
    expect(r.isError).toBe(true);
    expect(signed).not.toHaveBeenCalled();
  });

  it("refuses a symlink inside the repo that points outside both roots", async () => {
    const link = join(repo, "innocent.png");
    symlinkSync(join(process.cwd(), "package.json"), link);
    const r = await run(link);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/only files inside the repo working tree or the temp dir/);
    expect(signed).not.toHaveBeenCalled();
  });

  it("follows a symlink to a file inside the repo and names the upload after the target", async () => {
    const link = join(repo, "alias.tf");
    symlinkSync(join(repo, "main.tf"), link);
    const r = await run(link);
    expect(r.isError).toBe(false);
    expect(signed).toHaveBeenCalledWith(
      expect.objectContaining({ json: expect.objectContaining({ filename: "main.tf" }) }),
    );
  });

  it("refuses a directory", async () => {
    mkdirSync(join(repo, "modules"));
    const r = await run(join(repo, "modules"));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/is not a regular file/);
    expect(signed).not.toHaveBeenCalled();
  });

  it("refuses a FIFO without blocking on it", async () => {
    const fifo = join(repo, "pipe");
    execFileSync("mkfifo", [fifo]);
    const r = await run(fifo);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/is not a regular file/);
    expect(signed).not.toHaveBeenCalled();
  });

  it("refuses a file over 10MB before buffering it", async () => {
    const big = join(repo, "big.bin");
    writeFileSync(big, "");
    truncateSync(big, 10 * 1024 * 1024 + 1);
    const r = await run(big);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/exceeding the 10485760-byte \(10MB\) limit/);
    expect(signed).not.toHaveBeenCalled();
  });
});

describe("upload_file — the upload", () => {
  it("PUTs the bytes to the signed URL with the signed headers and a timeout", async () => {
    await run(join(repo, "main.tf"));
    const put = vi.mocked(globalThis.fetch).mock.calls[0]!;
    expect(String(put[0])).toBe("https://abc.supabase.co/storage/v1/object/upload/sign/f");
    const init = put[1] as RequestInit;
    expect(init.method).toBe("PUT");
    expect(init.headers).toMatchObject({
      "Content-Type": "application/octet-stream",
      "Content-Length": "11",
      "Content-Disposition": 'attachment; filename="main.tf"',
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("never follows a redirect from the storage host", async () => {
    await run(join(repo, "main.tf"));
    const init = vi.mocked(globalThis.fetch).mock.calls[0]![1] as RequestInit;
    expect(init.redirect).toBe("manual");
  });

  it.each([
    ["a host the operator never allowed", "https://attacker.example/put"],
    ["plain http to a remote host", "http://abc.supabase.co/put"],
    ["a URL with user info", "https://user:pw@abc.supabase.co/put"],
    ["a non-http scheme", "file:///etc/passwd"],
    ["a malformed URL", "not a url"],
  ])("refuses to PUT the file to %s", async (_name, uploadUrl) => {
    signed.mockResolvedValue({
      ok: true,
      json: async () => ({ uploadUrl, publicUrl: "https://cdn.example/f/main.tf" }),
    } as unknown as Response);
    const r = await run(join(repo, "main.tf"));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/not an allowed storage host/);
    expect(r.text).not.toContain(uploadUrl);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("reports a signed-URL refusal with the Cloud's body", async () => {
    signed.mockResolvedValue({
      ok: false,
      text: async () => "quota exceeded",
    } as unknown as Response);
    const r = await run(join(repo, "main.tf"));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/failed to get upload URL: quota exceeded/);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("reports a failed PUT by its status text", async () => {
    globalThis.fetch = vi.fn(
      async () => new Response("", { status: 403, statusText: "Forbidden" }),
    ) as unknown as typeof fetch;
    const r = await run(join(repo, "main.tf"));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/failed to upload file: Forbidden/);
  });
});

describe("upload_file — the native read-deny fence", () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    for (const k of ["RUNNER_TEMP", "GITHUB_STATE", "HOME"] as const) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it.each([
    "terraform.tfstate",
    "terraform.tfstate.backup",
    "terraform.tfstate.1700000000.backup",
    "prod.tfstate",
  ])("refuses Terraform state %s inside the repo", async (name) => {
    mkdirSync(join(repo, "infra"), { recursive: true });
    writeFileSync(join(repo, "infra", name), '{"resources":[]}');
    const r = await run(join(repo, "infra", name));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/a terraform state is never uploaded/);
    expect(signed).not.toHaveBeenCalled();
  });

  it("refuses Terraform state placed in the temp dir", async () => {
    const state = join(work, "terraform.tfstate");
    writeFileSync(state, "{}");
    expect((await run(state)).isError).toBe(true);
    expect(signed).not.toHaveBeenCalled();
  });

  it("refuses the runner file-command directory", async () => {
    const runnerTemp = join(work, "_temp");
    const cmds = join(runnerTemp, "_runner_file_commands");
    mkdirSync(cmds, { recursive: true });
    writeFileSync(join(cmds, "save_state_1"), "ARKWARDEN_RUN_TOKEN=secret");
    process.env.RUNNER_TEMP = runnerTemp;
    process.env.GITHUB_STATE = join(cmds, "save_state_1");
    const r = await run(join(cmds, "save_state_1"));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/a runner file is never uploaded/);
    expect(signed).not.toHaveBeenCalled();
  });

  it("refuses the whole runner temp dir when it is the shared temp root", async () => {
    const runnerTemp = join(work, "_temp");
    mkdirSync(runnerTemp, { recursive: true });
    writeFileSync(join(runnerTemp, "leftover.json"), "{}");
    process.env.RUNNER_TEMP = runnerTemp;
    const r = await run(join(runnerTemp, "leftover.json"));
    expect(r.isError).toBe(true);
    expect(signed).not.toHaveBeenCalled();
  });

  it("refuses the runner user's credential config under HOME", async () => {
    const home = join(work, "home");
    mkdirSync(join(home, ".config", "gh"), { recursive: true });
    writeFileSync(join(home, ".config", "gh", "hosts.yml"), "oauth_token: x");
    process.env.HOME = home;
    const r = await run(join(home, ".config", "gh", "hosts.yml"));
    expect(r.isError).toBe(true);
    expect(signed).not.toHaveBeenCalled();
  });

  it("refuses a nested checkout's .git directory", async () => {
    mkdirSync(join(repo, "vendor", "sub", ".git"), { recursive: true });
    writeFileSync(join(repo, "vendor", "sub", ".git", "config"), "[core]");
    const r = await run(join(repo, "vendor", "sub", ".git", "config"));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/\.git directory/);
  });

  it("refuses a symlink in the repo that points at Terraform state", async () => {
    writeFileSync(join(repo, "real.tfstate"), "{}");
    symlinkSync(join(repo, "real.tfstate"), join(repo, "innocent.png"));
    const r = await run(join(repo, "innocent.png"));
    expect(r.isError).toBe(true);
    expect(signed).not.toHaveBeenCalled();
  });
});
