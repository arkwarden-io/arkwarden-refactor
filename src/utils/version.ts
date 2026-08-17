import { getDevDependencyVersion as readDevDependencyVersion } from "@infraweaver-io/core/version";
import packageJson from "#package.json" with { type: "json" };

/** The pinned version of a bundled devDependency, read from this package's own manifest. */
export function getDevDependencyVersion(name: keyof typeof packageJson.devDependencies): string {
  return readDevDependencyVersion(packageJson, name);
}
