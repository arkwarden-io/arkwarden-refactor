import { posix } from "node:path";
import { gitShowManyOrNull } from "#app/mcp/gitShow";
import { isTfJsonPath, tfJsonToHcl } from "#app/mcp/terraform/jsonConfig";
import { gitExec } from "#app/utils/gitExec";

const TERRAFORM_FILE = /\.(?:tf|tofu)(?:\.json)?$/;

export interface TerraformFile {
  path: string;
  /** the file as HCL; a JSON configuration is read as the HCL it stands for */
  hcl: string;
}

/**
 * Every Terraform file of each directory at `ref`, not only the ones this run changed: a
 * directory is one configuration, and an override file or a sibling declares things the changed
 * file alone does not show. A directory with no Terraform file at `ref` is absent from the map.
 * A file that cannot be read as Terraform is not guessed at: if it is among `changed` it is
 * returned in `unreadable` so the caller can refuse, and an untouched one holds the same at both refs.
 */
export function readTerraformDirs(
  ref: string,
  dirs: readonly string[],
  changed: ReadonlySet<string>,
): { dirs: Map<string, TerraformFile[]>; unreadable: string[] } {
  const out = new Map<string, TerraformFile[]>();
  const unreadable: string[] = [];
  for (const dir of dirs) {
    const listing = gitExec(
      dir === "."
        ? ["ls-tree", "--full-tree", ref]
        : ["ls-tree", "--full-tree", ref, "--", `${dir}/`],
      { log: false },
    );
    const paths = listing
      .split("\n")
      .map((l) => /^(\d{6}) (\w+) [0-9a-f]+\t(.+)$/.exec(l.trim()))
      .flatMap((m) =>
        m?.[2] === "blob" && m[3] && posix.dirname(m[3]) === dir && TERRAFORM_FILE.test(m[3])
          ? [m[3]]
          : [],
      );
    if (paths.length === 0) continue;
    const files: TerraformFile[] = [];
    for (const [path, text] of gitShowManyOrNull(ref, paths)) {
      if (text === null) continue;
      const hcl = isTfJsonPath(path) && text.trim() !== "" ? tfJsonToHcl(text) : text;
      if (hcl === null) {
        if (changed.has(path)) unreadable.push(path);
        continue;
      }
      files.push({ path, hcl });
    }
    out.set(dir, files);
  }
  return { dirs: out, unreadable };
}
