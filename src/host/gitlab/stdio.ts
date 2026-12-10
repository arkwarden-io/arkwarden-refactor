// SPDX-License-Identifier: AGPL-3.0-or-later

import { StringDecoder } from "node:string_decoder";
import type { StdioGuard } from "#app/host/azureDevOps/stdio";
import { neutralizeControl } from "#app/host/gitlab/log";

/**
 * Everything this process prints reaches the GitLab runner, which turns `ESC[0K` followed by
 * `section_start:` or `section_end:` into a collapsible job-log section. A merge request controls
 * much of what `assess` prints (finding paths and evidence, scanner output), so the two writers
 * are wrapped and every line is neutralised on its way out. Output is held until a newline so a
 * sequence split over two writes is still seen whole; a tail with no newline is written when the
 * guard is restored or the process exits.
 */

type Write = typeof process.stdout.write;

/** A line this long without a newline is flushed anyway, keeping a tail that could start a sequence. */
const MAX_PENDING = 65_536;
const KEEP_TAIL = 8;

function wrap(stream: NodeJS.WriteStream) {
  const original = stream.write;
  const raw = original.bind(stream) as Write;
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  const flush = (final: boolean): void => {
    if (final) {
      buffer += decoder.end();
      if (buffer !== "") raw(neutralizeControl(buffer));
      buffer = "";
      return;
    }
    const newline = buffer.lastIndexOf("\n");
    if (newline >= 0) {
      raw(neutralizeControl(buffer.slice(0, newline + 1)));
      buffer = buffer.slice(newline + 1);
    }
    if (buffer.length > MAX_PENDING) {
      const safe = neutralizeControl(buffer);
      raw(safe.slice(0, safe.length - KEEP_TAIL));
      buffer = safe.slice(safe.length - KEEP_TAIL);
    }
  };

  stream.write = ((chunk: unknown, encodingOrCb?: unknown, cb?: unknown): boolean => {
    const done = typeof encodingOrCb === "function" ? encodingOrCb : cb;
    buffer += typeof chunk === "string" ? chunk : decoder.write(Buffer.from(chunk as Uint8Array));
    flush(false);
    if (typeof done === "function") process.nextTick(done as () => void);
    return true;
  }) as Write;

  return { original, flush };
}

export function guardGitLabStdio(): StdioGuard {
  const out = wrap(process.stdout);
  const err = wrap(process.stderr);
  let restored = false;

  const restore = (): void => {
    if (restored) return;
    restored = true;
    process.off("exit", restore);
    out.flush(true);
    err.flush(true);
    process.stdout.write = out.original;
    process.stderr.write = err.original;
  };
  process.on("exit", restore);

  return {
    // GitLab has no logging commands of its own: a line is printed like any other, through the guard.
    trusted(line) {
      process.stdout.write(`${line}\n`);
    },
    restore,
  };
}
