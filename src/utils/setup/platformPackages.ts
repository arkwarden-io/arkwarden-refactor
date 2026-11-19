/**
 * Which of an agent CLI's platform packages this runner needs.
 *
 * The CLIs ship as a small wrapper package whose `optionalDependencies` are one
 * platform binary per OS, CPU and libc (`@anthropic-ai/claude-code-linux-x64`,
 * `opencode-linux-x64`, …), 150 to 250 MB each. `npm install` picks the matching
 * ones and downloads them on every run; the wrapper tarball it was already
 * caching is under 1% of the bytes. These helpers make the same choice npm would,
 * so the big tarballs can be fetched, verified and cached by `install.ts` instead.
 *
 * Pure on purpose: the platform is passed in, nothing here touches the disk or the
 * network.
 */

export type PlatformInfo = {
  /** `process.platform` */
  os: string;
  /** `process.arch` */
  cpu: string;
  /** the C library on Linux; undefined elsewhere or when it cannot be told. */
  libc: "glibc" | "musl" | undefined;
  /** whether an x64 CPU has AVX2; undefined when it cannot be told. */
  avx2: boolean | undefined;
};

/** The fields of a package manifest npm filters optional dependencies on. */
export type PlatformManifest = {
  os?: string[] | undefined;
  cpu?: string[] | undefined;
  libc?: string[] | undefined;
};

/**
 * npm's rule for an `os` / `cpu` / `libc` list: a plain entry allows that value,
 * a `!`-prefixed one forbids it. A list of only forbidden values allows the rest;
 * an absent or empty list allows everything.
 */
export function platformListAllows(list: readonly string[] | undefined, value: string): boolean {
  if (!list || list.length === 0) return true;
  const allowed = list.filter((entry) => !entry.startsWith("!"));
  const forbidden = list.filter((entry) => entry.startsWith("!")).map((entry) => entry.slice(1));
  if (forbidden.includes(value)) return false;
  return allowed.length === 0 || allowed.includes(value);
}

/** whether npm would install this package on this platform. */
export function isCompatiblePlatformPackage(
  manifest: PlatformManifest,
  platform: PlatformInfo,
): boolean {
  if (!platformListAllows(manifest.os, platform.os)) return false;
  if (!platformListAllows(manifest.cpu, platform.cpu)) return false;
  // libc is only meaningful on Linux, and only when the runner's can be told
  if (platform.os === "linux" && platform.libc && manifest.libc?.length) {
    return platformListAllows(manifest.libc, platform.libc);
  }
  return true;
}

/**
 * OpenCode ships a `-baseline` x64 build for CPUs without AVX2 beside the normal
 * one, and npm installs both because neither declares anything that tells them
 * apart. A CPU known to have AVX2 never runs the baseline build, so it is not
 * fetched: that is 178 MB saved. When the CPU cannot be read, both are kept.
 */
export function isUnneededBaselineVariant(name: string, platform: PlatformInfo): boolean {
  return name.endsWith("-baseline") && platform.cpu === "x64" && platform.avx2 === true;
}

/** an exact version, which is the only spec whose tarball URL and digest are known without resolving. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function isExactVersion(spec: string): boolean {
  return EXACT_VERSION.test(spec);
}

/** `/proc/cpuinfo` flags line → whether the CPU has AVX2. */
export function cpuinfoHasAvx2(cpuinfo: string): boolean {
  return /^flags\s*:.*\bavx2\b/m.test(cpuinfo);
}
