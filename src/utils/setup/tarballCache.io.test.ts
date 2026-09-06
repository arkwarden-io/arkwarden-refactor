import { beforeEach, describe, expect, it, vi } from "vitest";
import { restoreTarball, saveTarball } from "#app/utils/setup/tarballCache";

const cache = vi.hoisted(() => ({
  isFeatureAvailable: vi.fn(),
  restoreCache: vi.fn(),
  saveCache: vi.fn(),
}));
vi.mock("@actions/cache", () => cache);
vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), warning: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

/**
 * The restore/save half of the tarball cache. `tarballCache.test.ts` pins the
 * KEY; these pin the two properties the module note makes load-bearing: it is
 * entirely best-effort (no failure here may fail a run), and it never claims a
 * hit it cannot show a file for. `@actions/cache` is mocked at the module
 * boundary — there is no cache service off GitHub Actions.
 */
const params = {
  tarballPath: "/tmp/opencode-ai-1.18.18.tgz",
  packageName: "opencode-ai",
  version: "1.18.18",
};

beforeEach(() => {
  cache.isFeatureAvailable.mockReset().mockReturnValue(true);
  cache.restoreCache.mockReset();
  cache.saveCache.mockReset();
});

describe("restoreTarball", () => {
  it("restores by the version-specific key and reports a hit", async () => {
    cache.restoreCache.mockResolvedValue("infraweaver-npm-tarball-opencode-ai-1.18.18");
    expect(await restoreTarball(params)).toBe(true);
    expect(cache.restoreCache).toHaveBeenCalledWith(
      [params.tarballPath],
      "infraweaver-npm-tarball-opencode-ai-1.18.18",
    );
  });

  it("reports a miss when the service has nothing under the key", async () => {
    cache.restoreCache.mockResolvedValue(undefined);
    expect(await restoreTarball(params)).toBe(false);
  });

  it("is a miss, not a throw, when the cache service fails", async () => {
    cache.restoreCache.mockRejectedValue(new Error("cache service unavailable"));
    expect(await restoreTarball(params)).toBe(false);
  });

  it("does not touch the service off GitHub Actions", async () => {
    cache.isFeatureAvailable.mockReturnValue(false);
    expect(await restoreTarball(params)).toBe(false);
    expect(cache.restoreCache).not.toHaveBeenCalled();
  });
});

describe("saveTarball", () => {
  it("saves under the same key restore reads", async () => {
    cache.saveCache.mockResolvedValue(1);
    await saveTarball(params);
    expect(cache.saveCache).toHaveBeenCalledWith(
      [params.tarballPath],
      "infraweaver-npm-tarball-opencode-ai-1.18.18",
    );
  });

  it("swallows a lost race (ReserveCacheError) and every other failure", async () => {
    cache.saveCache.mockRejectedValue(new Error("ReserveCacheError: already reserved"));
    await expect(saveTarball(params)).resolves.toBeUndefined();
  });

  it("does not touch the service off GitHub Actions", async () => {
    cache.isFeatureAvailable.mockReturnValue(false);
    await saveTarball(params);
    expect(cache.saveCache).not.toHaveBeenCalled();
  });
});
