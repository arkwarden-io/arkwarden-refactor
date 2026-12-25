import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bundledNpmCli } from "#app/utils/npmCli";
import {
  installEnv,
  installFromNpmTarball,
  verifyTarballIntegrity,
} from "#app/utils/setup/install";

vi.mock("#app/utils/npmCli", () => ({ bundledNpmCli: vi.fn(() => undefined) }));

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
}));

vi.mock("node:fs", () => ({
  chmodSync: vi.fn(),
  createWriteStream: vi.fn(() => ({})),
  existsSync: vi.fn(() => false),
  mkdirSync: vi.fn(),
  mkdtempSync: vi.fn((prefix: string) => `${prefix}RANDOM`),
  readFileSync: vi.fn(),
  rmSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

vi.mock("node:stream/promises", () => ({
  pipeline: vi.fn(async () => undefined),
}));

vi.mock("#app/utils/cli", () => ({
  log: {
    info: vi.fn(),
    debug: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  },
}));

const TEMP = join("tmp", "arkwarden-install-test");

const existsSyncMock = vi.mocked(existsSync);
// tar and npm run through execFile. The suite keeps describing each step by the
// result it produces (`spawnResult`) and the (command, args, options) it was
// started with, so the mock below turns one into the other.
const spawnSyncMock = vi.fn();
const execFileMock = vi.mocked(execFile);
function wireExecFile(): void {
  execFileMock.mockImplementation(((
    command: string,
    args: string[],
    options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    const r = spawnSyncMock(command, args, options) as {
      status: number | null;
      stdout: string;
      stderr: string;
    };
    if (r.status === 0) callback(null, r.stdout, r.stderr);
    else
      callback(Object.assign(new Error("Command failed"), { code: r.status }), r.stdout, r.stderr);
    return {} as ReturnType<typeof execFile>;
  }) as unknown as typeof execFile);
}
const readFileSyncMock = vi.mocked(readFileSync);

// the bytes our mocked download "writes", plus the digests a registry would
// publish for them — so integrity assertions exercise real hashing.
const TARBALL_BYTES = Buffer.from("fake-tarball-bytes");
const TARBALL_INTEGRITY = `sha512-${createHash("sha512").update(TARBALL_BYTES).digest("base64")}`;
const TARBALL_SHASUM = createHash("sha1").update(TARBALL_BYTES).digest("hex");

/** the per-version manifest npm returns for an exact pin. */
function manifestResponse(dist: unknown = { integrity: TARBALL_INTEGRITY }): Response {
  return fakeResponse({ json: { dist } });
}

type FakeResponseInit = {
  ok?: boolean;
  status?: number;
  statusText?: string;
  json?: unknown;
  body?: unknown;
  headers?: Record<string, string>;
  headersGet?: (name: string) => string | null;
};

function fakeResponse(init: FakeResponseInit = {}): Response {
  const headers = init.headersGet ? { get: init.headersGet } : new Headers(init.headers ?? {});
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    statusText: init.statusText ?? "OK",
    headers,
    json: async () => init.json,
    body: "body" in init ? init.body : {},
  } as unknown as Response;
}

function spawnResult(init: { status?: number | null; stdout?: string; stderr?: string } = {}): {
  status: number;
  stdout: string;
  stderr: string;
} {
  return {
    status: init.status ?? 0,
    stdout: init.stdout ?? "",
    stderr: init.stderr ?? "",
  };
}

function stubFetch(...responses: Response[]): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn();
  for (const response of responses) {
    fetchMock.mockResolvedValueOnce(response);
  }
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function fetchUrl(fetchMock: ReturnType<typeof vi.fn>, index: number): string {
  const call = fetchMock.mock.calls.at(index);
  if (!call) throw new Error(`expected fetch call at index ${index}`);
  return String(call[0]);
}

beforeEach(() => {
  vi.stubEnv("ARKWARDEN_TEMP_DIR", TEMP);
  vi.stubEnv("NPM_REGISTRY", "");
  wireExecFile();
  spawnSyncMock.mockReset();
  spawnSyncMock.mockReturnValue(spawnResult());
  readFileSyncMock.mockReturnValue(TARBALL_BYTES);
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("installEnv — what the CLI's npm install may see", () => {
  it("keeps the path, proxy, CA and npm settings and drops every credential", () => {
    const env = installEnv({
      PATH: "/usr/bin",
      HOME: "/home/runner",
      HTTPS_PROXY: "http://proxy:3128",
      https_proxy: "http://proxy:3128",
      NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
      npm_config_registry: "https://registry.example",
      GITHUB_TOKEN: "ghs_secret",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc",
      ARKWARDEN_API_TOKEN: "akw_secret",
    });

    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/runner",
      HTTPS_PROXY: "http://proxy:3128",
      https_proxy: "http://proxy:3128",
      NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
      npm_config_registry: "https://registry.example",
      AUTHORIZED: "1",
    });
  });

  it("is what the dependency install is spawned with, under a timeout", async () => {
    vi.stubEnv("GITHUB_TOKEN", "ghs_secret");
    existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
    stubFetch(manifestResponse(), fakeResponse());

    await installFromNpmTarball({
      packageName: "mytool",
      version: "1.2.3",
      executablePath: "bin/cli.js",
      installDependencies: true,
    });

    const call = spawnSyncMock.mock.calls.at(-1);
    const options = call?.[2] as { env: NodeJS.ProcessEnv; timeout: number };
    expect(options.env.GITHUB_TOKEN).toBeUndefined();
    expect(options.timeout).toBeGreaterThan(0);
  });
});

describe("installFromNpmTarball", () => {
  const params = {
    packageName: "mytool",
    version: "1.2.3",
    executablePath: "bin/cli.js",
  };
  const installRoot = join(TEMP, "mytool");
  const cliPath = join(installRoot, "package", "bin/cli.js");

  it("throws when ARKWARDEN_TEMP_DIR is not set", async () => {
    vi.stubEnv("ARKWARDEN_TEMP_DIR", undefined);
    await expect(installFromNpmTarball(params)).rejects.toThrow("ARKWARDEN_TEMP_DIR not set");
  });

  it("returns the cached binary without fetching", async () => {
    existsSyncMock.mockReturnValue(true);
    const fetchMock = stubFetch();

    await expect(installFromNpmTarball(params)).resolves.toBe(cliPath);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("downloads, extracts, and chmods an exact version from the default registry", async () => {
    existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
    const fetchMock = stubFetch(manifestResponse(), fakeResponse());

    await expect(installFromNpmTarball(params)).resolves.toBe(cliPath);

    expect(fetchUrl(fetchMock, 0)).toBe("https://registry.npmjs.org/mytool/1.2.3");
    expect(fetchUrl(fetchMock, 1)).toBe("https://registry.npmjs.org/mytool/-/mytool-1.2.3.tgz");
    // the tarball goes into a private mkdtemp directory under the run's temp dir, created
    // exclusively (`wx`: never through a pre-planted symlink) and owner-only
    const tarball = join(`${TEMP}${sep}npm-tarball-RANDOM`, "mytool-1.2.3.tgz");
    expect(mkdtempSync).toHaveBeenCalledWith(join(TEMP, "npm-tarball-"));
    expect(createWriteStream).toHaveBeenCalledWith(tarball, { flags: "wx", mode: 0o600 });
    expect(spawnSyncMock).toHaveBeenCalledWith(
      "tar",
      ["-xzf", tarball, "-C", installRoot],
      expect.objectContaining({ encoding: "utf-8", timeout: expect.any(Number) }),
    );
    expect(chmodSync).toHaveBeenCalledWith(cliPath, 0o755);
  });

  it("resolves 'latest' through the registry metadata first", async () => {
    existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
    const fetchMock = stubFetch(
      fakeResponse({
        json: {
          "dist-tags": { latest: "9.9.9" },
          versions: { "9.9.9": { dist: { integrity: TARBALL_INTEGRITY } } },
        },
      }),
      fakeResponse(),
    );

    await installFromNpmTarball({ ...params, version: "latest" });

    expect(fetchUrl(fetchMock, 0)).toBe("https://registry.npmjs.org/mytool");
    expect(fetchUrl(fetchMock, 1)).toBe("https://registry.npmjs.org/mytool/-/mytool-9.9.9.tgz");
  });

  it("resolves caret ranges within the range, not to dist-tags.latest", async () => {
    vi.stubEnv("NPM_REGISTRY", "https://npm.corp.example");
    existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
    // dist-tags.latest is a MAJOR ahead of the range: taking it would be a
    // silent major bump, which is what this previously did.
    const fetchMock = stubFetch(
      fakeResponse({
        json: {
          "dist-tags": { latest: "3.0.0" },
          versions: {
            "1.4.0": { dist: { integrity: TARBALL_INTEGRITY } },
            "3.0.0": { dist: { integrity: TARBALL_INTEGRITY } },
          },
        },
      }),
      fakeResponse(),
    );

    await installFromNpmTarball({ ...params, version: "^1.0.0" });

    expect(fetchUrl(fetchMock, 0)).toBe("https://npm.corp.example/mytool");
    expect(fetchUrl(fetchMock, 1)).toBe("https://npm.corp.example/mytool/-/mytool-1.4.0.tgz");
  });

  it("throws when no published version satisfies the range", async () => {
    existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
    stubFetch(
      fakeResponse({
        json: { "dist-tags": { latest: "3.0.0" }, versions: { "3.0.0": {} } },
      }),
    );

    await expect(installFromNpmTarball({ ...params, version: "^1.0.0" })).rejects.toThrow(
      `No published version of mytool satisfies "^1.0.0"`,
    );
  });

  it("throws and warns when version resolution fails", async () => {
    stubFetch(fakeResponse({ ok: false, status: 500 }));

    await expect(installFromNpmTarball({ ...params, version: "~2.0.0" })).rejects.toThrow(
      "Failed to query registry: 500",
    );
  });

  it("stringifies non-Error registry failures in the warning", async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce("registry offline");
    vi.stubGlobal("fetch", fetchMock);

    await expect(installFromNpmTarball({ ...params, version: "latest" })).rejects.toBe(
      "registry offline",
    );
  });

  it("URL-encodes scoped package names in the tarball URL", async () => {
    existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
    const fetchMock = stubFetch(manifestResponse(), fakeResponse());

    await installFromNpmTarball({
      ...params,
      packageName: "@scope/pkg",
      version: "2.0.0",
    });

    expect(fetchUrl(fetchMock, 0)).toBe("https://registry.npmjs.org/@scope%2Fpkg/2.0.0");
    expect(fetchUrl(fetchMock, 1)).toBe("https://registry.npmjs.org/@scope%2Fpkg/-/pkg-2.0.0.tgz");
  });

  it("throws when the tarball download fails", async () => {
    stubFetch(
      manifestResponse(),
      fakeResponse({ ok: false, status: 404, statusText: "Not Found" }),
    );

    await expect(installFromNpmTarball(params)).rejects.toThrow(
      "Failed to download tarball: 404 Not Found",
    );
  });

  it("throws when the tarball response has no body", async () => {
    stubFetch(manifestResponse(), fakeResponse({ body: null }));

    await expect(installFromNpmTarball(params)).rejects.toThrow("Response body is null");
  });

  it("surfaces tar stderr when extraction fails", async () => {
    stubFetch(manifestResponse(), fakeResponse());
    spawnSyncMock.mockReturnValue(spawnResult({ status: 1, stderr: "tar: boom" }));

    await expect(installFromNpmTarball(params)).rejects.toThrow(
      "Failed to extract tarball: tar: boom",
    );
  });

  it("falls back to 'Unknown error' when tar produces no output", async () => {
    stubFetch(manifestResponse(), fakeResponse());
    spawnSyncMock.mockReturnValue(spawnResult({ status: 1 }));

    await expect(installFromNpmTarball(params)).rejects.toThrow(
      "Failed to extract tarball: Unknown error",
    );
  });

  it("throws when the executable is missing from the extracted package", async () => {
    existsSyncMock.mockReturnValue(false);
    stubFetch(manifestResponse(), fakeResponse());

    await expect(installFromNpmTarball(params)).rejects.toThrow(
      `Executable not found in extracted package at ${cliPath}`,
    );
  });

  it("runs npm install with the AUTHORIZED guard flag when installDependencies is set", async () => {
    existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
    stubFetch(manifestResponse(), fakeResponse());

    await installFromNpmTarball({ ...params, installDependencies: true });

    expect(spawnSyncMock).toHaveBeenCalledTimes(2);
    expect(spawnSyncMock).toHaveBeenLastCalledWith(
      "npm",
      ["install", "--omit=dev"],
      expect.objectContaining({
        cwd: join(TEMP, "mytool", "package"),
        env: expect.objectContaining({ AUTHORIZED: "1" }),
      }),
    );
  });

  it("runs node's own npm script rather than the npm on PATH, which may be a broken copy", async () => {
    existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
    vi.mocked(bundledNpmCli).mockReturnValueOnce("/node/lib/npm-cli.js");
    stubFetch(manifestResponse(), fakeResponse());

    await installFromNpmTarball({ ...params, installDependencies: true });

    expect(spawnSyncMock).toHaveBeenLastCalledWith(
      process.execPath,
      ["/node/lib/npm-cli.js", "install", "--omit=dev"],
      expect.anything(),
    );
  });

  describe("the baseline platform package an AVX2 CPU does not need", () => {
    const platformDesc = Object.getOwnPropertyDescriptor(process, "platform");
    const archDesc = Object.getOwnPropertyDescriptor(process, "arch");
    const WRAPPER = {
      optionalDependencies: { "mytool-linux-x64": "1.0.0", "mytool-linux-x64-baseline": "1.0.0" },
    };

    function setHost(platform: string, arch: string): void {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      Object.defineProperty(process, "arch", { value: arch, configurable: true });
    }

    function stubHost(cpuFlags: string): ReturnType<typeof vi.fn> {
      setHost("linux", "x64");
      readFileSyncMock.mockImplementation(((path: string) => {
        if (path.endsWith("package.json")) return JSON.stringify(WRAPPER);
        if (path === "/proc/cpuinfo") return `flags\t\t: fpu ${cpuFlags}\n`;
        return TARBALL_BYTES;
      }) as unknown as typeof readFileSync);
      const platformManifest = {
        os: ["linux"],
        cpu: ["x64"],
        dist: { integrity: TARBALL_INTEGRITY },
      };
      const fetchMock = vi.fn(async (url: string) =>
        url.endsWith("/1.0.0") ? fakeResponse({ json: platformManifest }) : fakeResponse(),
      );
      // the wrapper's own digest request comes first
      fetchMock.mockResolvedValueOnce(manifestResponse());
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    afterEach(() => {
      if (platformDesc) Object.defineProperty(process, "platform", platformDesc);
      if (archDesc) Object.defineProperty(process, "arch", archDesc);
    });

    const fetched = (fetchMock: ReturnType<typeof vi.fn>): string[] =>
      fetchMock.mock.calls.map((call) => String(call[0]));

    it("is not downloaded, and an empty package at its pinned version stands in for it", async () => {
      existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
      const fetchMock = stubHost("avx avx2");

      await installFromNpmTarball({ ...params, installDependencies: true });

      const urls = fetched(fetchMock);
      expect(urls).toContain(
        "https://registry.npmjs.org/mytool-linux-x64/-/mytool-linux-x64-1.0.0.tgz",
      );
      expect(urls.some((url) => url.includes("baseline/-/"))).toBe(false);

      // so `npm install` finds the dependency satisfied instead of downloading it itself
      const stubDir = join(installRoot, "package", "node_modules", "mytool-linux-x64-baseline");
      expect(mkdirSync).toHaveBeenCalledWith(stubDir, { recursive: true });
      const written = vi
        .mocked(writeFileSync)
        .mock.calls.find((call) => call[0] === join(stubDir, "package.json"));
      expect(JSON.parse(String(written?.[1]))).toMatchObject({
        name: "mytool-linux-x64-baseline",
        version: "1.0.0",
      });
      // and the wanted package is untouched by the install flags
      expect(spawnSyncMock).toHaveBeenLastCalledWith(
        "npm",
        ["install", "--omit=dev"],
        expect.anything(),
      );
    });

    it("is downloaded like any other when the CPU cannot be shown to have AVX2", async () => {
      existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
      const fetchMock = stubHost("avx");

      await installFromNpmTarball({ ...params, installDependencies: true });

      expect(fetched(fetchMock)).toContain(
        "https://registry.npmjs.org/mytool-linux-x64-baseline/-/mytool-linux-x64-baseline-1.0.0.tgz",
      );
      expect(writeFileSync).not.toHaveBeenCalled();
    });
  });

  it("throws when dependency installation fails", async () => {
    existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
    stubFetch(manifestResponse(), fakeResponse());
    spawnSyncMock
      .mockReturnValueOnce(spawnResult())
      .mockReturnValueOnce(spawnResult({ status: 1, stderr: "EACCES" }));

    await expect(installFromNpmTarball({ ...params, installDependencies: true })).rejects.toThrow(
      "Failed to install dependencies: EACCES",
    );
  });

  it("falls back to npm stdout, then 'Unknown error', when npm fails silently", async () => {
    existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
    stubFetch(manifestResponse(), fakeResponse());
    spawnSyncMock
      .mockReturnValueOnce(spawnResult())
      .mockReturnValueOnce(spawnResult({ status: 1, stdout: "npm ERR! 403" }));

    await expect(installFromNpmTarball({ ...params, installDependencies: true })).rejects.toThrow(
      "Failed to install dependencies: npm ERR! 403",
    );

    existsSyncMock.mockReset();
    existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
    stubFetch(manifestResponse(), fakeResponse());
    spawnSyncMock
      .mockReturnValueOnce(spawnResult())
      .mockReturnValueOnce(spawnResult({ status: 1 }));

    await expect(installFromNpmTarball({ ...params, installDependencies: true })).rejects.toThrow(
      "Failed to install dependencies: Unknown error",
    );
  });
});

describe("tarball integrity verification", () => {
  const params = {
    packageName: "mytool",
    version: "1.2.3",
    executablePath: "bin/cli.js",
  };

  it("installs when the published sha512 integrity matches", async () => {
    existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
    stubFetch(manifestResponse({ integrity: TARBALL_INTEGRITY }), fakeResponse());

    await expect(installFromNpmTarball(params)).resolves.toBeDefined();
  });

  it("accepts a legacy shasum when no SRI integrity is published", async () => {
    existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
    stubFetch(manifestResponse({ shasum: TARBALL_SHASUM }), fakeResponse());

    await expect(installFromNpmTarball(params)).resolves.toBeDefined();
  });

  it("REFUSES to extract a tarball whose digest does not match", async () => {
    existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
    stubFetch(
      manifestResponse({
        integrity: `sha512-${Buffer.from("wrong").toString("base64")}`,
      }),
      fakeResponse(),
    );

    await expect(installFromNpmTarball(params)).rejects.toThrow(/Integrity check FAILED/);
    // the critical assertion: a tampered tarball is never unpacked
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it("REFUSES to install when the registry publishes no digest at all", async () => {
    existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
    stubFetch(manifestResponse({}), fakeResponse());

    await expect(installFromNpmTarball(params)).rejects.toThrow(
      /registry published no integrity digest/,
    );
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it("throws when the integrity metadata cannot be fetched", async () => {
    existsSyncMock.mockReturnValueOnce(false).mockReturnValue(true);
    stubFetch(fakeResponse({ ok: false, status: 404 }));

    await expect(installFromNpmTarball(params)).rejects.toThrow(
      "Failed to fetch integrity metadata for mytool@1.2.3: 404",
    );
  });

  describe("verifyTarballIntegrity", () => {
    it("passes if ANY digest in a multi-digest SRI string matches", () => {
      readFileSyncMock.mockReturnValue(TARBALL_BYTES);
      expect(() =>
        verifyTarballIntegrity("t.tgz", { integrity: `sha512-nope ${TARBALL_INTEGRITY}` }, "p@1"),
      ).not.toThrow();
    });

    it("rejects an SRI naming an algorithm this runtime cannot compute", () => {
      readFileSyncMock.mockReturnValue(TARBALL_BYTES);
      expect(() => verifyTarballIntegrity("t.tgz", { integrity: "notahash-abc" }, "p@1")).toThrow(
        /Integrity check FAILED/,
      );
    });

    it("reports both expected and actual on a shasum mismatch", () => {
      readFileSyncMock.mockReturnValue(TARBALL_BYTES);
      expect(() => verifyTarballIntegrity("t.tgz", { shasum: "deadbeef" }, "p@1")).toThrow(
        new RegExp(`expected deadbeef, got ${TARBALL_SHASUM}`),
      );
    });
  });
});
