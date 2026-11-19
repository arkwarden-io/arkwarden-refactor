import { describe, expect, it } from "vitest";
import {
  cpuinfoHasAvx2,
  isCompatiblePlatformPackage,
  isExactVersion,
  isUnneededBaselineVariant,
  type PlatformInfo,
  platformListAllows,
} from "#app/utils/setup/platformPackages";

const linuxX64: PlatformInfo = { os: "linux", cpu: "x64", libc: "glibc", avx2: true };

describe("platformListAllows", () => {
  it("allows everything when there is no list", () => {
    expect(platformListAllows(undefined, "linux")).toBe(true);
    expect(platformListAllows([], "linux")).toBe(true);
  });

  it("follows npm's allow and !forbid entries", () => {
    expect(platformListAllows(["linux"], "linux")).toBe(true);
    expect(platformListAllows(["linux"], "darwin")).toBe(false);
    expect(platformListAllows(["!win32"], "linux")).toBe(true);
    expect(platformListAllows(["!win32"], "win32")).toBe(false);
    expect(platformListAllows(["linux", "!linux"], "linux")).toBe(false);
  });
});

describe("isCompatiblePlatformPackage", () => {
  it("keeps the package built for this OS and CPU and drops the others", () => {
    expect(isCompatiblePlatformPackage({ os: ["linux"], cpu: ["x64"] }, linuxX64)).toBe(true);
    expect(isCompatiblePlatformPackage({ os: ["linux"], cpu: ["arm64"] }, linuxX64)).toBe(false);
    expect(isCompatiblePlatformPackage({ os: ["darwin"], cpu: ["x64"] }, linuxX64)).toBe(false);
  });

  it("filters on libc for Linux only", () => {
    expect(isCompatiblePlatformPackage({ os: ["linux"], libc: ["musl"] }, linuxX64)).toBe(false);
    expect(isCompatiblePlatformPackage({ os: ["linux"], libc: ["glibc"] }, linuxX64)).toBe(true);
    // a runner whose libc cannot be told does not guess
    expect(
      isCompatiblePlatformPackage(
        { os: ["linux"], libc: ["musl"] },
        { ...linuxX64, libc: undefined },
      ),
    ).toBe(true);
  });

  it("treats a package that declares nothing as installable", () => {
    expect(isCompatiblePlatformPackage({}, linuxX64)).toBe(true);
  });
});

describe("isUnneededBaselineVariant", () => {
  it("drops the baseline build only on an x64 CPU known to have AVX2", () => {
    expect(isUnneededBaselineVariant("opencode-linux-x64-baseline", linuxX64)).toBe(true);
    expect(
      isUnneededBaselineVariant("opencode-linux-x64-baseline", { ...linuxX64, avx2: false }),
    ).toBe(false);
    expect(
      isUnneededBaselineVariant("opencode-linux-x64-baseline", { ...linuxX64, avx2: undefined }),
    ).toBe(false);
    expect(isUnneededBaselineVariant("opencode-linux-x64", linuxX64)).toBe(false);
  });
});

describe("isExactVersion", () => {
  it("accepts a pinned version and nothing that needs resolving", () => {
    expect(isExactVersion("2.1.285")).toBe(true);
    expect(isExactVersion("1.0.0-beta.1")).toBe(true);
    for (const spec of ["^1.0.0", "~1.0.0", "latest", "npm:other@1.0.0", ">=1", "1.x", ""]) {
      expect(isExactVersion(spec), spec).toBe(false);
    }
  });
});

describe("cpuinfoHasAvx2", () => {
  it("reads the flags line", () => {
    expect(cpuinfoHasAvx2("processor : 0\nflags\t\t: fpu sse4_2 avx avx2 bmi1\n")).toBe(true);
    expect(cpuinfoHasAvx2("processor : 0\nflags\t\t: fpu sse4_2 avx\n")).toBe(false);
    expect(cpuinfoHasAvx2("model name : avx2 in a name\nflags : fpu\n")).toBe(false);
  });
});
