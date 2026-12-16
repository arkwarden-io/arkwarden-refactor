import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/**
 * The PATH with every directory that holds `tool` left out, so the tool is "not installed" whatever
 * the machine running the test has. The scanner looks a tool up on PATH; a test that does not mean
 * to run it takes it off.
 */
export function pathWithout(tool: string, path = process.env.PATH ?? ""): string {
  return path
    .split(delimiter)
    .filter((dir) => dir !== "" && !existsSync(join(dir, tool)))
    .join(delimiter);
}
