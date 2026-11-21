import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "arktype";
import { fileTypeFromBuffer } from "file-type";
import type { CloudToolContext } from "#app/mcp/capabilityContext";
import { execute, tool } from "#app/mcp/shared";
import { log } from "#app/utils/cli";
import { cloudRequest } from "#app/utils/cloud/cloudClient";
import { runnerEnv } from "#app/utils/processEnv";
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
function resolveUploadPath(requested: string): string {
  const real = fs.realpathSync(requested);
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
  if (inRepo && isWithin(real, path.join(repoRoot, ".git"))) {
    throw new Error("upload_file: refusing to read from the .git directory.");
  }
  // The temp root is agent-readable, but run credentials (the module-fetch SSH
  // private key) are written into a dedicated subdir there. `upload_file` yields
  // a permanent PUBLIC URL, so reading that subdir is a prompt-injection
  // exfiltration sink — deny any path traversing the credentials segment.
  if (real.split(path.sep).includes(MODULE_FETCH_CRED_SUBDIR)) {
    throw new Error("upload_file: refusing to read from the run credentials directory.");
  }
  return real;
}

export function UploadFileTool(ctx: CloudToolContext) {
  return tool({
    mutates: true,
    name: "upload_file",
    description:
      "upload a file to get a permanent public URL. use for screenshots, artifacts, or any files you want to reference in PRs/comments. max 10MB, images/text/archives allowed. when embedding uploaded images in comments or PR bodies, always use markdown image syntax: ![description](url)",
    parameters: UploadFileParams,
    execute: execute(async (params) => {
      // validate + resolve the path before reading: upload_file yields a
      // permanent public URL, so an unconstrained read is an exfiltration sink.
      const safePath = resolveUploadPath(params.path);
      const { size } = fs.statSync(safePath);
      if (size > MAX_UPLOAD_BYTES) {
        throw new Error(
          `upload_file: '${params.path}' is ${size} bytes, exceeding the ${MAX_UPLOAD_BYTES}-byte (10MB) limit.`,
        );
      }
      // read file from disk eagerly on purpose to avoid its content being changed by the time it's uploaded
      const buffer = fs.readFileSync(safePath);
      const filename = path.basename(safePath);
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

      const uploadResponse = await fetch(uploadUrl, {
        method: "PUT",
        headers: {
          "Content-Type": contentType,
          // should be set automatically, but given this header is signed it's better to be explicit
          "Content-Length": String(contentLength),
          ...(contentDisposition && { "Content-Disposition": contentDisposition }),
        },
        body: buffer,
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
