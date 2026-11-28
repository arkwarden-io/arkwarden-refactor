import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

/**
 * What reading one file through a pinned descriptor came to. Absent and unreadable are
 * different answers: a caller that treats "could not read" as "nothing there" lets an
 * attacker-made directory, device or oversize file stand in for an empty one.
 */
export type BoundedRead =
  | { kind: "text"; text: string }
  | { kind: "absent" }
  | { kind: "too_large" }
  | { kind: "not_regular" }
  | { kind: "error"; code: string };

const CHUNK = 64 * 1024;

/**
 * Open `path` ONCE, check the descriptor (not the path) is a regular file within `maxBytes`, and
 * read at most `maxBytes + 1` bytes from that descriptor. The path is never statted separately, so
 * it cannot be swapped between the check and the read; with `followSymlinks: false` a symlink in
 * the last position is refused (`O_NOFOLLOW`, where the platform has it). `O_NONBLOCK` keeps the
 * open of a FIFO from waiting for a writer; a FIFO, socket or device is `not_regular` and is never
 * read.
 */
export function readRegularFileBounded(
  path: string,
  maxBytes: number,
  options: { followSymlinks?: boolean } = {},
): BoundedRead {
  const follow = options.followSymlinks ?? true;
  let fd: number;
  try {
    const flags =
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (follow ? 0 : (constants.O_NOFOLLOW ?? 0));
    fd = openSync(path, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code ?? "UNKNOWN";
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    // a symlink opened with O_NOFOLLOW fails ELOOP (EMLINK on some BSDs)
    if (code === "ELOOP" || code === "EMLINK") return { kind: "not_regular" };
    return { kind: "error", code };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { kind: "not_regular" };
    if (stat.size > maxBytes) return { kind: "too_large" };
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const buf = Buffer.allocUnsafe(Math.min(CHUNK, maxBytes + 1 - total));
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { kind: "too_large" };
      chunks.push(n === buf.length ? buf : buf.subarray(0, n));
    }
    return { kind: "text", text: Buffer.concat(chunks, total).toString("utf8") };
  } catch (error) {
    return { kind: "error", code: (error as NodeJS.ErrnoException | null)?.code ?? "UNKNOWN" };
  } finally {
    closeSync(fd);
  }
}
