import { posix } from "node:path";
import { gitShowManyOrNull } from "#app/mcp/gitShow";
import { isTfJsonPath, tfJsonToHcl } from "#app/mcp/terraform/jsonConfig";
import { gitExec } from "#app/utils/gitExec";

const TERRAFORM_FILE = /\.(?:tf|tofu)(?:\.json)?$/;
const VARIABLES_FILE = /\.tfvars(?:\.json)?$/;

/**
 * Terraform and OpenTofu skip a hidden file or an editor's leftover (`IsIgnoredFile`) when they
 * list a directory's configuration: whatever it holds is declared nowhere. Of the three spellings
 * (`.x`, `x~`, `#x#`) only the first can also end like a configuration file. Files opened by name
 * (`.terraform.lock.hcl`, a `-backend-config`) and `*.auto.tfvars` are read whatever they are called.
 */
export function isIgnoredByTerraform(path: string): boolean {
  return TERRAFORM_FILE.test(path) && posix.basename(path.replace(/\\/g, "/")).startsWith(".");
}

/** a file of a configuration that either binary loads: HCL or JSON, and not one they ignore */
export const isTerraformSource = (path: string) =>
  TERRAFORM_FILE.test(path) && !isIgnoredByTerraform(path);

export interface TerraformFile {
  path: string;
  /** the file as HCL; a JSON configuration is read as the HCL it stands for, unless `raw` */
  hcl: string;
}

/** git modes of a regular file; anything else at a Terraform file's path (a symlink, a submodule) is not read as text */
const REGULAR_FILE_MODES = new Set(["100644", "100755"]);

/** how many paths one `git ls-tree` is asked about, to stay under the argument limit */
const LS_TREE_CHUNK = 200;

/** the entries of `git ls-tree -z` output: `<mode> <type> <object>\t<path>`, paths exactly as stored */
function lsTreeEntries(listing: string): { mode: string; type: string; path: string }[] {
  return listing.split("\0").flatMap((entry) => {
    const tab = entry.indexOf("\t");
    if (tab < 0) return [];
    const [mode = "", type = ""] = entry.slice(0, tab).split(" ");
    return [{ mode, type, path: entry.slice(tab + 1) }];
  });
}

/** `:(literal)` makes a name with glob characters in it mean itself */
const literal = (path: string) => `:(literal)${path}`;

/**
 * Every loaded Terraform file of each directory at `ref`, not only the ones this run changed: a
 * directory is one configuration, and an override file or a sibling declares things the changed
 * file alone does not show. A directory with no Terraform file at `ref` is absent from the map.
 *
 * Nothing is guessed at. The listing is NUL-separated, so a name git would quote (non-ASCII,
 * a tab) is read as stored. Only a regular file is read as text: a symlink's "content" is its
 * target path, which declares nothing, so one among `changed` is returned in `unreadable`, as is
 * a file that cannot be turned into HCL, and a changed path that exists at `ref` but did not show
 * up in its directory's listing. The caller refuses or escalates on `unreadable`.
 *
 * `strict` reports every file that cannot be read, changed or not.
 *
 * `includeIgnored` also returns the files both binaries skip: they declare nothing, but whoever
 * can read the repository can read them. `includeVariables` also returns the `.tfvars` files, as
 * they are written.
 */
export function readTerraformDirs(
  ref: string,
  dirs: readonly string[],
  changed: ReadonlySet<string>,
  {
    raw = false,
    includeIgnored = false,
    includeVariables = false,
    strict = false,
  }: { raw?: boolean; includeIgnored?: boolean; includeVariables?: boolean; strict?: boolean } = {},
): { dirs: Map<string, TerraformFile[]>; unreadable: string[] } {
  const isTerraform = includeIgnored
    ? (path: string) => TERRAFORM_FILE.test(path)
    : isTerraformSource;
  const isWanted = (path: string) =>
    isTerraform(path) || (includeVariables && VARIABLES_FILE.test(path));
  const out = new Map<string, TerraformFile[]>();
  const unreadable: string[] = [];
  for (const dir of dirs) {
    const listing = lsTreeEntries(
      gitExec(
        dir === "."
          ? ["ls-tree", "-z", "--full-tree", ref]
          : ["ls-tree", "-z", "--full-tree", ref, "--", literal(`${dir}/`)],
        { log: false },
      ),
    ).filter((e) => posix.dirname(e.path) === dir && isWanted(e.path));
    const listed = new Set(listing.map((e) => e.path));

    // a changed path of this directory the listing did not show: ask for it by name, and refuse
    // what exists
    const missing = [...changed].filter(
      (p) => posix.dirname(p) === dir && isWanted(p) && !listed.has(p),
    );
    for (let i = 0; i < missing.length; i += LS_TREE_CHUNK) {
      const asked = missing.slice(i, i + LS_TREE_CHUNK);
      for (const e of lsTreeEntries(
        gitExec(["ls-tree", "-z", "--full-tree", ref, "--", ...asked.map(literal)], { log: false }),
      )) {
        if (asked.includes(e.path)) unreadable.push(e.path);
      }
    }

    const paths: string[] = [];
    for (const e of listing) {
      if (e.type === "blob" && REGULAR_FILE_MODES.has(e.mode)) paths.push(e.path);
      else if (strict || changed.has(e.path)) unreadable.push(e.path);
    }
    if (paths.length === 0) continue;
    const files: TerraformFile[] = [];
    for (const [path, text] of gitShowManyOrNull(ref, paths)) {
      if (text === null) continue;
      const hcl = !raw && isTfJsonPath(path) && text.trim() !== "" ? tfJsonToHcl(text) : text;
      if (hcl === null) {
        if (strict || changed.has(path)) unreadable.push(path);
        continue;
      }
      files.push({ path, hcl });
    }
    out.set(dir, files);
  }
  return { dirs: out, unreadable };
}
