// SPDX-License-Identifier: AGPL-3.0-or-later

import { StringDecoder } from "node:string_decoder";
import { neutralizeCommands } from "#app/host/azureDevOps/log";

/**
 * Everything this process prints reaches the Azure Pipelines agent, which scans each step's
 * stdout for logging commands (`##vso[...]`, `##[...]`) and acts on one found ANYWHERE in a
 * line. A pull request controls a good deal of what `assess` prints: finding file names and
 * evidence in the report, scanner chatter on stderr, error messages. So instead of trusting
 * each call site, the process's two writers are wrapped and every line is neutralised on its
 * way out. The logging commands this program means to send go through `trusted` only.
 *
 * Output is held until a newline so a marker split over two writes (`##` then `vso[`) is still
 * seen whole. A tail with no newline is written when the guard is restored or the process exits.
 */

/** A line this long without a newline is flushed anyway, keeping a tail that could start a marker. */
const MAX_PENDING = 65_536;
const KEEP_TAIL = 32;

type Write = typeof process.stdout.write;

export interface StdioGuard {
  /** Print a logging command this program built, bypassing neutralisation. */
  trusted(line: string): void;
  /** Flush what is pending and put the previous writers back. */
  restore(): void;
}

interface Wrapped {
  readonly original: Write;
  readonly stream: NodeJS.WriteStream;
  readonly flush: (final: boolean) => void;
  readonly pending: () => boolean;
}

/** how far back from the end a half-written marker is looked for: the agent takes none with more padding */
const LOOK_BACK = 1024;

/**
 * Where text that could become a marker with more input begins: the start of a trailing run of
 * `#` and whitespace, with any partial `vso` after it. The end of the text when there is none.
 */
function openMarkerStart(text: string): number {
  let end = text.length;
  const partial = /(?:vso|vs|v)?$/i.exec(text.slice(-4));
  if (partial) end -= partial[0].length;
  let start = end;
  while (start > 0 && end - start < LOOK_BACK && /[#\s]/.test(text[start - 1] ?? "")) start--;
  return text.slice(start, end).includes("#") ? start : text.length;
}

function wrap(stream: NodeJS.WriteStream): Wrapped {
  const original = stream.write;
  const raw = original.bind(stream) as Write;
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  const emit = (text: string): void => {
    if (text !== "") raw(neutralizeCommands(text));
  };
  const flush = (final: boolean): void => {
    if (final) buffer += decoder.end();
    const newline = buffer.lastIndexOf("\n");
    if (final) {
      emit(buffer);
      buffer = "";
    } else if (newline >= 0) {
      emit(buffer.slice(0, newline + 1));
      buffer = buffer.slice(newline + 1);
    }
    if (buffer.length > MAX_PENDING) {
      // Neutralise the whole buffer BEFORE cutting it, so a marker is rewritten whole and the
      // cut cannot land inside one; then keep back anything at the end that could still turn
      // into a marker once more text arrives (`#`, `##`, `## `, `##v`, `##vs`). The kept part is
      // neutralised again with what follows, which the rewrite survives unchanged.
      const safe = neutralizeCommands(buffer);
      const cut = Math.min(safe.length - KEEP_TAIL, openMarkerStart(safe));
      raw(safe.slice(0, cut));
      buffer = safe.slice(cut);
    }
  };

  stream.write = ((chunk: unknown, encodingOrCb?: unknown, cb?: unknown): boolean => {
    const done = typeof encodingOrCb === "function" ? encodingOrCb : cb;
    buffer += typeof chunk === "string" ? chunk : decoder.write(Buffer.from(chunk as Uint8Array));
    flush(false);
    if (typeof done === "function") process.nextTick(done as () => void);
    return true;
  }) as Write;

  return { original, stream, flush, pending: () => buffer !== "" };
}

export function guardStdio(): StdioGuard {
  const out = wrap(process.stdout);
  const err = wrap(process.stderr);
  const rawOut = out.original.bind(process.stdout) as Write;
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
    trusted(line) {
      if (out.pending()) {
        out.flush(true);
        rawOut("\n");
      }
      rawOut(`${line}\n`);
    },
    restore,
  };
}
