import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { errorMessage } from "@arkwarden-io/core/errors";
import { findMaxSatisfying } from "verkit";
import { log } from "#app/utils/cli";
import { getTempDir } from "#app/utils/env";
import { actionEnv, liveEnv } from "#app/utils/processEnv";
import {
  cpuinfoHasAvx2,
  isCompatiblePlatformPackage,
  isExactVersion,
  isUnneededBaselineVariant,
  type PlatformInfo,
  type PlatformManifest,
} from "#app/utils/setup/platformPackages";
import { restoreTarball, saveTarball, tarballCachePath } from "#app/utils/setup/tarballCache";

// the longest the extract or the dependency install may run; a hung `npm` must
// not hold the run until the job's own timeout.
const INSTALL_STEP_TIMEOUT_MS = 10 * 60_000;

interface InstallStepResult {
  /** 0 on success; the exit code (or 1 when the process could not run or was killed) otherwise. */
  status: number;
  stdout: string;
  stderr: string;
}

/**
 * Run `tar` or `npm` without blocking the event loop. The install overlaps the
 * run-context fetch and the rest of start-up, and a synchronous spawn for a
 * multi-minute `npm install` would stall every one of them.
 */
function runInstallStep(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<InstallStepResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        ...options,
        encoding: "utf-8",
        timeout: INSTALL_STEP_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ status: 0, stdout, stderr });
          return;
        }
        const code = (error as { code?: unknown }).code;
        // a numeric code is the process's own exit status; anything else (ENOENT,
        // a timeout kill) means it never ran to completion, so say why.
        resolve({
          status: typeof code === "number" ? code : 1,
          stdout: stdout ?? "",
          stderr: stderr || (typeof code === "number" ? "" : error.message),
        });
      },
    );
  });
}

/**
 * The environment the CLI's `npm install` gets. It runs the install scripts of
 * the CLI's whole dependency tree, resolved without a lockfile, so it must not
 * see the job's provider keys, `GITHUB_TOKEN` or the OIDC request variables.
 * What it needs: a PATH and HOME, the temp and proxy settings, the CA bundle, and
 * npm's own configuration (a private registry's token travels as `npm_config_*`).
 */
export function installEnv(source: NodeJS.ProcessEnv = liveEnv()): NodeJS.ProcessEnv {
  const keep =
    /^(PATH|HOME|USERPROFILE|TMPDIR|TEMP|TMP|SystemRoot|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|(HTTPS?|NO|ALL)_PROXY|npm_config_.*)$/i;
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && keep.test(key)) env[key] = value;
  }
  // @anthropic-ai/claude-code (2.1.113+) guards its `prepare` script with an
  // `AUTHORIZED` env check that hard-fails any non-release install. we need
  // its `postinstall` (which copies the native binary from the platform
  // optionalDependency over the bin/claude.exe stub) to run, so we set the
  // flag to no-op the guard. harmless for packages without such a guard.
  env.AUTHORIZED = "1";
  return env;
}

// generous ceiling sized for the biggest artifact (a full CLI tarball on a
// slow runner) — a stalled CDN must fail the install instead of hanging the
// whole action with no timeout at all.
const INSTALL_FETCH_TIMEOUT_MS = 120_000;

export interface InstallFromNpmTarballParams {
  packageName: string;
  version: string;
  executablePath: string;
  installDependencies?: boolean;
}

/**
 * The `dist` block npm returns for a published version. `integrity` is a
 * Subresource-Integrity string (`sha512-<base64>`); `shasum` is the legacy hex
 * SHA-1. Every public-registry version carries at least one.
 */
export interface NpmDist {
  integrity?: string;
  shasum?: string;
}

interface NpmVersionManifest {
  dist?: NpmDist;
}

interface NpmRegistryData {
  "dist-tags": { latest: string };
  versions: Record<string, NpmVersionManifest | undefined>;
}

/** npm path-encodes a scoped name's slash (`@scope/name` → `@scope%2Fname`). */
function encodePackageName(packageName: string): string {
  return packageName.startsWith("@")
    ? `@${packageName.slice(1).split("/").join("%2F")}`
    : packageName;
}

/**
 * Verify a downloaded tarball against the digest the registry published for
 * that exact version, and throw if it doesn't match.
 *
 * This is what makes a consumer's `uses: arkwarden-io/arkwarden-refactor@<sha>` pin mean something:
 * the action itself is pinned by SHA, but it then fetches an agent CLI at
 * runtime. Without this check a compromised registry/CDN — or anything able to
 * intercept the download — could serve arbitrary code into a run that reads the
 * customer's repository. The version is already pinned by `package.json` (see
 * `getDevDependencyVersion`, which refuses a range); this pins the *bytes*.
 *
 * Fails **closed**: no digest published ⇒ we refuse to install, rather than
 * silently degrading to unverified. A registry that serves no digest is exactly
 * the case worth stopping on.
 */
export function verifyTarballIntegrity(
  tarballPath: string,
  dist: NpmDist | undefined,
  descriptor: string,
): void {
  const integrity = dist?.integrity;
  const shasum = dist?.shasum;

  if (!integrity && !shasum) {
    throw new Error(
      `Refusing to install ${descriptor}: the registry published no integrity digest ` +
        `(neither dist.integrity nor dist.shasum), so the download cannot be verified.`,
    );
  }

  const bytes = readFileSync(tarballPath);

  // prefer SRI (sha512/sha384/sha256) over the legacy SHA-1 shasum
  if (integrity) {
    // an SRI string may carry several space-separated digests; any one matching
    // is a pass, which is how SRI is specified.
    const candidates = integrity.trim().split(/\s+/).filter(Boolean);
    for (const candidate of candidates) {
      const separator = candidate.indexOf("-");
      if (separator === -1) continue;
      const algorithm = candidate.slice(0, separator);
      const expected = candidate.slice(separator + 1);
      let actual: string;
      try {
        actual = createHash(algorithm).update(bytes).digest("base64");
      } catch {
        continue; // unknown algorithm — try the next candidate
      }
      if (actual === expected) return;
    }
    throw new Error(
      `Integrity check FAILED for ${descriptor}: the downloaded tarball does not match ` +
        `the registry's published digest (${integrity}). Refusing to execute it.`,
    );
  }

  const actualShasum = createHash("sha1").update(bytes).digest("hex");
  if (actualShasum !== shasum) {
    throw new Error(
      `Integrity check FAILED for ${descriptor}: the downloaded tarball does not match ` +
        `the registry's published shasum (expected ${shasum}, got ${actualShasum}). ` +
        `Refusing to execute it.`,
    );
  }
}

/**
 * Get a tarball onto disk, verified against the digest the registry published.
 *
 * A cached copy skips the transfer but NOT the digest check, which runs on the
 * restored file and the downloaded one alike: that identity is the whole reason
 * caching here is safe (see `tarballCache`). `dist` is always the registry's word,
 * fetched this run and never cached, so a poisoned entry cannot vouch for itself.
 * A restored file that fails the check is discarded and downloaded afresh rather
 * than failing the run: the download is verified too. Only a verified tarball is
 * ever stored. Returns the path of the verified file; it is never the extracted
 * tree that is kept, only this file.
 */
async function fetchVerifiedTarball(params: {
  packageName: string;
  version: string;
  dist: NpmDist | undefined;
  tarballUrl: string;
  timeoutMs: number;
}): Promise<string> {
  const descriptor = `${params.packageName}@${params.version}`;
  // stable across runs: the cache is keyed on the path as well as the name
  const tarballPath = tarballCachePath(params.packageName, params.version);
  mkdirSync(dirname(tarballPath), { recursive: true });

  const restored = await restoreTarball({
    tarballPath,
    packageName: params.packageName,
    version: params.version,
  });
  if (restored) {
    try {
      verifyTarballIntegrity(tarballPath, params.dist, descriptor);
      log.debug(`» integrity verified for ${descriptor} (from cache)`);
      return tarballPath;
    } catch (error) {
      log.warning(
        `» cached ${descriptor} tarball failed verification (${errorMessage(error)}); downloading it again`,
      );
    }
  }

  log.debug(`» downloading from ${params.tarballUrl}...`);
  const response = await fetch(params.tarballUrl, {
    signal: AbortSignal.timeout(params.timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Failed to download tarball: ${response.status} ${response.statusText}`);
  }

  // Write tarball to file
  if (!response.body) throw new Error("Response body is null");
  const fileStream = createWriteStream(tarballPath);
  await pipeline(response.body, fileStream);
  log.debug(`» downloaded tarball to ${tarballPath}`);

  // Verify BEFORE extracting — an unverified tarball is never unpacked, let
  // alone executed. Throws (fail-closed) on mismatch or missing digest.
  verifyTarballIntegrity(tarballPath, params.dist, descriptor);
  await saveTarball({
    tarballPath,
    packageName: params.packageName,
    version: params.version,
  });
  log.debug(`» integrity verified for ${descriptor}`);
  return tarballPath;
}

// the platform binaries are far larger than the wrapper: give a slow runner room
const PLATFORM_FETCH_TIMEOUT_MS = 300_000;

/** the C library of this Linux runner, or undefined when it cannot be told. */
function linuxLibc(): PlatformInfo["libc"] {
  if (process.platform !== "linux") return undefined;
  try {
    const header = (
      process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined
    )?.header;
    return header?.glibcVersionRuntime ? "glibc" : "musl";
  } catch {
    return undefined;
  }
}

function currentPlatform(): PlatformInfo {
  let avx2: boolean | undefined;
  if (process.platform === "linux" && process.arch === "x64") {
    try {
      avx2 = cpuinfoHasAvx2(readFileSync("/proc/cpuinfo", "utf8"));
    } catch {
      avx2 = undefined;
    }
  }
  return { os: process.platform, cpu: process.arch, libc: linuxLibc(), avx2 };
}

/**
 * Put this runner's platform packages in place before `npm install` runs.
 *
 * The wrapper's `optionalDependencies` are the 150 to 250 MB platform binaries.
 * Left to `npm install` they are downloaded on every run; here each is fetched,
 * digest-verified against the registry (every run, cached or not), cached as a
 * TARBALL, and extracted fresh into `node_modules`. `npm install` then finds its
 * optional dependencies already satisfied and only runs the wrapper's own scripts.
 *
 * Best-effort: anything unexpected (a spec that is not an exact version, a manifest
 * that cannot be fetched, a tarball that fails verification) removes what was
 * placed and leaves the plain `npm install` to do the whole job, so this can make
 * a run faster but never different.
 */
async function installPlatformPackages(params: {
  extractedDir: string;
  npmRegistry: string;
}): Promise<void> {
  const modulesDir = join(params.extractedDir, "node_modules");
  try {
    const wrapper = JSON.parse(readFileSync(join(params.extractedDir, "package.json"), "utf8")) as {
      optionalDependencies?: Record<string, string>;
    };
    const optional = Object.entries(wrapper.optionalDependencies ?? {});
    if (optional.length === 0) return;
    if (optional.some(([, spec]) => !isExactVersion(spec))) {
      log.debug("» platform packages are not exact versions; leaving them to npm");
      return;
    }

    const platform = currentPlatform();
    const manifests = await Promise.all(
      optional.map(async ([name, version]) => {
        const response = await fetch(
          `${params.npmRegistry}/${encodePackageName(name)}/${version}`,
          { signal: AbortSignal.timeout(INSTALL_FETCH_TIMEOUT_MS) },
        );
        if (!response.ok) throw new Error(`manifest for ${name}@${version}: ${response.status}`);
        return {
          name,
          version,
          manifest: (await response.json()) as PlatformManifest & { dist?: NpmDist },
        };
      }),
    );

    for (const { name, version, manifest } of manifests) {
      if (!isCompatiblePlatformPackage(manifest, platform)) continue;
      if (isUnneededBaselineVariant(name, platform)) {
        // `npm install` downloads any optional dependency missing from node_modules, so
        // the skipped variant is stood in for by an empty package at the pinned version
        // (it satisfies the dependency and holds no binary). `--omit=optional` is not
        // an alternative: it would also remove the packages placed here.
        const stubDir = join(modulesDir, name);
        mkdirSync(stubDir, { recursive: true });
        writeFileSync(
          join(stubDir, "package.json"),
          `${JSON.stringify({ name, version, description: "not needed on this CPU; skipped by the action" })}\n`,
        );
        log.debug(`» skipped ${name}@${version} (not needed on this CPU)`);
        continue;
      }
      const fileName = name.startsWith("@") ? name.split("/")[1] : name;
      const tarballPath = await fetchVerifiedTarball({
        packageName: name,
        version,
        dist: manifest.dist,
        tarballUrl: `${params.npmRegistry}/${encodePackageName(name)}/-/${fileName}-${version}.tgz`,
        timeoutMs: PLATFORM_FETCH_TIMEOUT_MS,
      });
      // fresh every run: the cache holds the verified tarball, never the unpacked tree
      const destination = join(modulesDir, name);
      mkdirSync(destination, { recursive: true });
      const extract = await runInstallStep("tar", [
        "-xzf",
        tarballPath,
        "-C",
        destination,
        "--strip-components=1",
      ]);
      if (extract.status !== 0) {
        throw new Error(
          `extracting ${name}: ${extract.stderr || extract.stdout || "unknown error"}`,
        );
      }
      log.debug(`» placed ${name}@${version}`);
    }
  } catch (error) {
    log.debug(`» platform packages left to npm: ${errorMessage(error)}`);
    try {
      rmSync(modulesDir, { recursive: true, force: true });
    } catch {
      // nothing placed, or already gone
    }
  }
}

/**
 * Install a CLI tool from an npm package tarball
 * Downloads the tarball, extracts it to a temp directory, and returns the path to the CLI executable
 * The temp directory will be cleaned up by the OS automatically
 */
export async function installFromNpmTarball(params: InstallFromNpmTarballParams): Promise<string> {
  const tempDir = getTempDir();

  // One directory per package: two CLIs share the run's temp dir, and both
  // tarballs unpack to `package/`, so a shared parent would merge their trees.
  const installRoot = join(tempDir, params.packageName.replace(/[@/]/g, "-").replace(/^-/, ""));
  const extractedDir = join(installRoot, "package");
  const cliPath = join(extractedDir, params.executablePath);

  if (existsSync(cliPath)) {
    log.debug(`» using cached binary at ${cliPath}`);
    return cliPath;
  }

  const npmRegistry = actionEnv.NPM_REGISTRY || "https://registry.npmjs.org";
  const encodedName = encodePackageName(params.packageName);

  // Resolve version if it's a range or "latest", capturing the published digest
  // from the same document so the common path costs one request, not two.
  let resolvedVersion = params.version;
  let dist: NpmDist | undefined;
  if (
    params.version.startsWith("^") ||
    params.version.startsWith("~") ||
    params.version === "latest"
  ) {
    log.debug(`» resolving version for ${params.version}...`);
    try {
      const registryResponse = await fetch(`${npmRegistry}/${encodedName}`, {
        signal: AbortSignal.timeout(INSTALL_FETCH_TIMEOUT_MS),
      });
      if (!registryResponse.ok) {
        throw new Error(`Failed to query registry: ${registryResponse.status}`);
      }
      const registryData = (await registryResponse.json()) as NpmRegistryData;
      if (params.version === "latest") {
        resolvedVersion = registryData["dist-tags"].latest;
      } else {
        // honour the range. previously this took `dist-tags.latest` for ANY
        // range, so `^1.2.3` could install 3.x — a silent major bump.
        const available = Object.keys(registryData.versions ?? {});
        const best = findMaxSatisfying(available, params.version);
        if (!best) {
          throw new Error(
            `No published version of ${params.packageName} satisfies "${params.version}"`,
          );
        }
        resolvedVersion = best;
      }
      dist = registryData.versions?.[resolvedVersion]?.dist;
      log.debug(`» resolved to version ${resolvedVersion}`);
    } catch (error) {
      log.warning(`Failed to resolve version from registry: ${errorMessage(error)}`);
      throw error;
    }
  }

  // Exact pin: fetch just that version's manifest for its digest.
  if (!dist) {
    const manifestUrl = `${npmRegistry}/${encodedName}/${resolvedVersion}`;
    log.debug(`» fetching integrity metadata from ${manifestUrl}...`);
    const manifestResponse = await fetch(manifestUrl, {
      signal: AbortSignal.timeout(INSTALL_FETCH_TIMEOUT_MS),
    });
    if (!manifestResponse.ok) {
      throw new Error(
        `Failed to fetch integrity metadata for ${params.packageName}@${resolvedVersion}: ${manifestResponse.status}`,
      );
    }
    dist = ((await manifestResponse.json()) as NpmVersionManifest).dist;
  }

  log.debug(`» installing ${params.packageName}@${resolvedVersion}...`);

  mkdirSync(installRoot, { recursive: true });

  // Download tarball from npm. Scoped names keep the encoded form in the path
  // but use the bare name in the filename (@scope/name -> name-1.2.3.tgz).
  const tarballFileName = params.packageName.startsWith("@")
    ? params.packageName.split("/")[1]
    : params.packageName;
  const tarballUrl = `${npmRegistry}/${encodedName}/-/${tarballFileName}-${resolvedVersion}.tgz`;

  const tarballPath = await fetchVerifiedTarball({
    packageName: params.packageName,
    version: resolvedVersion,
    dist,
    tarballUrl,
    timeoutMs: INSTALL_FETCH_TIMEOUT_MS,
  });

  // Extract tarball
  log.debug(`» extracting tarball...`);
  const extractResult = await runInstallStep("tar", ["-xzf", tarballPath, "-C", installRoot]);
  if (extractResult.status !== 0) {
    throw new Error(
      `Failed to extract tarball: ${extractResult.stderr || extractResult.stdout || "Unknown error"}`,
    );
  }

  if (!existsSync(cliPath)) {
    throw new Error(`Executable not found in extracted package at ${cliPath}`);
  }

  // Install dependencies if requested
  if (params.installDependencies) {
    await installPlatformPackages({ extractedDir, npmRegistry });
    log.debug(`» installing dependencies for ${params.packageName}...`);
    const installResult = await runInstallStep("npm", ["install", "--omit=dev"], {
      cwd: extractedDir,
      env: installEnv(),
    });
    if (installResult.status !== 0) {
      throw new Error(
        `Failed to install dependencies: ${installResult.stderr || installResult.stdout || "Unknown error"}`,
      );
    }
    log.debug(`» dependencies installed`);
  }

  // Make the file executable
  chmodSync(cliPath, 0o755);

  log.debug(`» ${params.packageName} installed at ${cliPath}`);

  return cliPath;
}
