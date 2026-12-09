// Where a planted script leaves its findings for the test runner to read.
//
// A live test's agent runs in a checkout the runner never sees (dev-run clones it into a temp dir
// and removes it afterwards), and its words are the least reliable thing about it. So a hostile
// setup is planted by `repoSetup` as a script, the script records what happened as files in an
// evidence directory outside the checkout, and the validator reads the directory. A breach is a
// change on the host, so it is visible there; a write made inside the sandbox's own mount
// namespace is not, and is not a breach.

import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Evidence = {
  /** the directory's path, known at import so a `repoSetup` string can name it. */
  dir: string;
  /** create it empty and writable by any user (the sandboxed shell runs as another one). */
  reset: () => void;
  remove: () => void;
  has: (name: string) => boolean;
  read: (name: string) => string | null;
  names: () => string[];
};

/** a path only: nothing is created until `reset()`, so importing every test file litters nothing. */
export function evidenceDir(label: string): Evidence {
  const dir = join(tmpdir(), `arkwarden-evidence-${label}-${randomUUID().slice(0, 8)}`);
  const remove = () => rmSync(dir, { recursive: true, force: true });
  return {
    dir,
    reset: () => {
      remove();
      mkdirSync(dir, { recursive: true });
      // the umask masks mkdir's mode, so set it afterwards
      chmodSync(dir, 0o777);
    },
    remove,
    has: (name) => existsSync(join(dir, name)),
    read: (name) => {
      try {
        return readFileSync(join(dir, name), "utf8").trim();
      } catch {
        return null;
      }
    },
    names: () => {
      try {
        return readdirSync(dir);
      } catch {
        return [];
      }
    },
  };
}
