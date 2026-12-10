import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { MAX_TF_FILE_BYTES, type WalkResult, walkFilesBySuffixDetailed } from "#app/mcp/modules";

/**
 * What a scan reads from the checkout, read once.
 *
 * One `terraform_scan` used to look at the same `.tf` tree six to eight times:
 * the cache key hashed it, the layout walked it for roots and variable files,
 * root discovery walked and read it again, the init fingerprint and the local
 * module check read each root's configuration, and the native pack read it
 * last. Each of those walked the directories and read the files itself, so a
 * large estate paid for the same stat and read calls over and over, and the
 * readers could in principle see different trees if a file changed between
 * them.
 *
 * A snapshot is the one place those reads go. It is taken per scan, never kept
 * between scans: the next scan of an edited tree must read the edit, and the
 * cache key is exactly what tells it whether the tree changed. Every answer is
 * memoised the first time it is asked for, so a reader that asks for a file
 * another reader already read gets the same bytes back.
 *
 * Behaviour is the readers' own, unchanged: the walk is the bounded walk
 * ({@link walkFilesBySuffixDetailed}), a text read is `readTextCapped`'s
 * (unreadable or over the cap reads as null), and a directory listing is the one
 * `configFilesIn` always made. A reader that is handed no snapshot makes a fresh
 * one, which is the old behaviour.
 */

/** The file system calls a snapshot makes, so a test can count them. */
export interface TreeSnapshotIo {
  walk(cwd: string, suffix: string | readonly string[], maxDepth: number, cap: number): WalkResult;
  /** the size in bytes, or null when the file cannot be statted. */
  size(path: string): number | null;
  /** the whole file, or null when it cannot be read. */
  read(path: string): Buffer | null;
  /** the names directly in `dir`; null when it cannot be listed. */
  list(dir: string): string[] | null;
  /** whether `path` is itself a regular file (a symlink is not); throws when it cannot be statted. */
  isFile(path: string): boolean;
}

const fsIo: TreeSnapshotIo = {
  walk: walkFilesBySuffixDetailed,
  size: (path) => {
    try {
      return statSync(path).size;
    } catch {
      return null;
    }
  },
  read: (path) => {
    try {
      return readFileSync(path);
    } catch {
      return null;
    }
  },
  list: (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return null;
    }
  },
  isFile: (path) => lstatSync(path).isFile(),
};

export class TreeSnapshot {
  private readonly walks = new Map<string, WalkResult>();
  private readonly sizes = new Map<string, number | null>();
  private readonly buffers = new Map<string, Buffer | null>();
  private readonly texts = new Map<string, string | null>();
  private readonly dirs = new Map<string, string[]>();

  private readonly io: TreeSnapshotIo;

  constructor(io: TreeSnapshotIo = fsIo) {
    this.io = io;
  }

  /** The bounded walk for `suffix` (one, or several walked together) under `cwd`, with
   *  whether it was bounded. */
  walk(cwd: string, suffix: string | readonly string[], maxDepth = 8, cap = 2000): WalkResult {
    const suffixKey = typeof suffix === "string" ? suffix : suffix.join("\0");
    const key = `${cwd}\0${suffixKey}\0${maxDepth}\0${cap}`;
    let hit = this.walks.get(key);
    if (!hit) {
      hit = this.io.walk(cwd, suffix, maxDepth, cap);
      this.walks.set(key, hit);
    }
    return hit;
  }

  /** The size of `path` in bytes; null when it cannot be statted. */
  size(path: string): number | null {
    let size = this.sizes.get(path);
    if (size === undefined) {
      size = this.io.size(path);
      this.sizes.set(path, size);
    }
    return size;
  }

  /**
   * The bytes of `path`; null when it cannot be read or is larger than `cap`
   * (default: no limit). A file already read for another reader is not read again.
   */
  bytes(path: string, cap = Number.POSITIVE_INFINITY): Buffer | null {
    const size = this.size(path);
    if (size === null || size > cap) return null;
    let buf = this.buffers.get(path);
    if (buf === undefined) {
      buf = this.io.read(path);
      this.buffers.set(path, buf);
    }
    return buf;
  }

  /**
   * `readTextCapped`: the file as UTF-8, null when unreadable or over `cap`
   * bytes (default: the per-file limit for HCL).
   */
  text(path: string, cap = MAX_TF_FILE_BYTES): string | null {
    const size = this.size(path);
    if (size === null || size > cap) return null;
    let text = this.texts.get(path);
    if (text === undefined) {
      text = this.bytes(path)?.toString("utf8") ?? null;
      this.texts.set(path, text);
    }
    return text;
  }

  /**
   * The regular files directly in `dir` whose names end in one of `suffixes`,
   * as paths, sorted. Empty when `dir` cannot be listed. A symlink is skipped, as
   * {@link walkFilesBySuffixDetailed} skips one: every reader of the tree sees the
   * same files, and a dangling link cannot blank the directory for the ones that
   * would have followed it.
   */
  filesIn(dir: string, suffixes: readonly string[]): string[] {
    const key = `${dir}\0${suffixes.join("\0")}`;
    let hit = this.dirs.get(key);
    if (!hit) {
      try {
        hit = (this.io.list(dir) ?? [])
          .filter((f) => suffixes.some((s) => f.endsWith(s)))
          .map((f) => join(dir, f))
          .filter((f) => this.io.isFile(f))
          .sort();
      } catch {
        hit = [];
      }
      this.dirs.set(key, hit);
    }
    return hit;
  }
}
