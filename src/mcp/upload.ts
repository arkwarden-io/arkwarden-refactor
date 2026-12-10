import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "arktype";
import { fileTypeFromBuffer } from "file-type";
import { nativeReadDenyReason } from "#app/agents/nativeReadDenies";
import type { CloudToolContext } from "#app/mcp/capabilityContext";
import { execute, tool } from "#app/mcp/shared";
import { log } from "#app/utils/cli";
import { cloudRequest } from "#app/utils/cloud/cloudClient";
import { resolveApiUrl } from "#app/utils/cloud/cloudFetchCore";
import { storageUrl } from "#app/utils/cloud/evidenceUpload";
import { liveEnv, runnerEnv } from "#app/utils/processEnv";
import { MODULE_FETCH_CRED_SUBDIR } from "#app/utils/setup/moduleFetch";

/** Server enforces this at `/api/upload/signed-url`; mirror it locally so an
 *  oversized file is rejected before being buffered into memory. */
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

const UploadFileParams = type({
  path: type.string.describe(
    "absolute path to a file inside the repo working tree or the temp dir",
  ),
});

function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve and validate an upload path. `upload_file` returns a permanent PUBLIC
 * URL, so an unconstrained read is a one-shot secret-exfiltration primitive
 * under prompt injection (auth.json, materialized cloud-credential JSON,
 * $GITHUB_EVENT_PATH, …). Constrain reads to the repo working tree or the OS
 * temp dir (where agents scratch screenshots/artifacts), and never the `.git`
 * dir. realpath both sides so symlinks can't escape the boundary.
 */
function assertUploadablePath(requested: string, real: string, agentTmp?: string): void {
  const repoRoot = fs.realpathSync(runnerEnv.GITHUB_WORKSPACE || process.cwd());
  const tmpRoot = fs.realpathSync(os.tmpdir());

  const inRepo = isWithin(real, repoRoot);
  const inTmp = isWithin(real, tmpRoot);
  if (!inRepo && !inTmp) {
    throw new Error(
      `upload_file: refusing to read '${requested}' — only files inside the repo ` +
        `working tree or the temp dir may be uploaded.`,
    );
  }
  // any `.git` segment, not only the workspace root's: a checkout nested under the
  // workspace (actions/checkout `path:`) keeps its config and remotes in its own.
  if (inRepo && path.relative(repoRoot, real).split(path.sep).includes(".git")) {
    throw new Error("upload_file: refusing to read from the .git directory.");
  }
  // The files the agent's native Read/Grep/Glob/Edit/Write are fenced out of
  // (Terraform state, the runner's file commands and credentials) stay out of this
  // read-and-publish path too: it is the same data class with a public URL on it.
  const denied = nativeReadDenyReason(real, liveEnv(), agentTmp);
  if (denied) {
    throw new Error(
      `upload_file: refusing to read '${requested}' — a ${denied} is never uploaded.`,
    );
  }
  // The temp root is agent-readable, but run credentials (the module-fetch SSH
  // private key) are written into a dedicated subdir there. `upload_file` yields
  // a permanent PUBLIC URL, so reading that subdir is a prompt-injection
  // exfiltration sink — deny any path traversing the credentials segment.
  if (real.split(path.sep).includes(MODULE_FETCH_CRED_SUBDIR)) {
    throw new Error("upload_file: refusing to read from the run credentials directory.");
  }
}

/** an uploaded file: the bytes read through the descriptor that was checked, and where it really is. */
type OpenedUpload = { buffer: Buffer; real: string };

/**
 * Open the file once, then check and read that same descriptor. A path checked and
 * read later can be swapped for a symlink in between by the sandboxed shell; the
 * descriptor cannot. Only a regular file is accepted (a FIFO or device would block or
 * stream without end), the size comes from `fstat` of the descriptor, and the path
 * the guard judges is the one the descriptor names: `/proc/self/fd` on Linux, or the
 * re-resolved path whose device and inode must match the descriptor elsewhere.
 */
function readUploadable(requested: string, agentTmp?: string): OpenedUpload {
  // O_NONBLOCK so that opening a FIFO returns at once and is then refused below
  const fd = fs.openSync(requested, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) {
      throw new Error(`upload_file: '${requested}' is not a regular file.`);
    }
    const real =
      process.platform === "linux"
        ? fs.readlinkSync(`/proc/self/fd/${fd}`)
        : fs.realpathSync(requested);
    const named = fs.statSync(real);
    if (named.ino !== opened.ino || named.dev !== opened.dev) {
      throw new Error(`upload_file: '${requested}' changed while it was being opened.`);
    }
    assertUploadablePath(requested, real, agentTmp);
    if (opened.size > MAX_UPLOAD_BYTES) {
      throw new Error(
        `upload_file: '${requested}' is ${opened.size} bytes, exceeding the ${MAX_UPLOAD_BYTES}-byte (10MB) limit.`,
      );
    }
    // read eagerly on purpose to avoid its content being changed by the time it's uploaded
    return { buffer: fs.readFileSync(fd), real };
  } finally {
    fs.closeSync(fd);
  }
}

export function UploadFileTool(ctx: CloudToolContext & { tmpdir?: string }) {
  return tool({
    mutates: true,
    reach: "github",
    name: "upload_file",
    description:
      "upload a file to get a permanent public URL. use for screenshots, artifacts, or any files you want to reference in PRs/comments. max 10MB, images/text/archives allowed. when embedding uploaded images in comments or PR bodies, always use markdown image syntax: ![description](url)",
    parameters: UploadFileParams,
    execute: execute(async (params) => {
      // validate the opened file before reading it: upload_file yields a
      // permanent public URL, so an unconstrained read is an exfiltration sink.
      const { buffer, real } = readUploadable(params.path, ctx.tmpdir);
      const filename = path.basename(real);
      const contentLength = buffer.length;

      const fileType = await fileTypeFromBuffer(buffer);
      const contentType = fileType?.mime || "application/octet-stream";

      const response = await cloudRequest({
        path: "/api/upload/signed-url",
        method: "POST",
        credential: ctx.apiToken,
        json: {
          filename,
          contentType,
          contentLength,
        },
      });

      if (!response.ok) {
        const error = await response.text();
        throw new Error(`failed to get upload URL: ${error}`);
      }

      const { uploadUrl, publicUrl, contentDisposition } = (await response.json()) as {
        uploadUrl: string;
        publicUrl: string;
        contentDisposition?: string | undefined;
      };

      // the signed URL is the Cloud's word, not ours: the same storage-host check the evidence
      // upload applies (https, no user info, an allowed host), and no redirect is followed.
      const target = storageUrl(uploadUrl, new URL(resolveApiUrl()));
      if (!target) {
        throw new Error(
          "upload_file: the Cloud returned an upload URL that is not an allowed storage host; the file was not sent.",
        );
      }

      const uploadResponse = await fetch(target, {
        method: "PUT",
        headers: {
          "Content-Type": contentType,
          // should be set automatically, but given this header is signed it's better to be explicit
          "Content-Length": String(contentLength),
          ...(contentDisposition && { "Content-Disposition": contentDisposition }),
        },
        body: buffer,
        // a redirect would be an answer, never a hop to another host
        redirect: "manual",
        // sized for a large artifact on a slow uplink; without it a stalled
        // signed-URL PUT hangs the tool call (and the run) indefinitely.
        signal: AbortSignal.timeout(120_000),
      });

      if (!uploadResponse.ok) {
        throw new Error(`failed to upload file: ${uploadResponse.statusText}`);
      }

      log.info(`» uploaded file ${publicUrl}`);

      return { success: true, publicUrl, filename, contentLength, contentType };
    }),
  });
}
