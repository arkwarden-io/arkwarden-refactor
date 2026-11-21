import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  openCodeCacheHome,
  resetModelsCatalog,
  seedModelsCatalog,
} from "#app/utils/agent/openCodeCatalog";

vi.mock("#app/utils/cli", () => ({
  log: { info: vi.fn(), warning: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock("#app/utils/processEnv", () => ({ liveEnv: () => ({}) }));

const CATALOG = JSON.stringify({ opencode: { id: "opencode", models: { "big-pickle": {} } } });

function respond(body: string, init: ResponseInit = { status: 200 }): typeof fetch {
  return vi.fn(async () => new Response(body, init)) as unknown as typeof fetch;
}

let cache: string;
beforeEach(() => {
  resetModelsCatalog();
  cache = mkdtempSync(join(tmpdir(), "ih-oc-cache-"));
});
afterEach(() => {
  rmSync(cache, { recursive: true, force: true });
});

describe("seedModelsCatalog", () => {
  it("writes the live catalogue to opencode/models.json, byte for byte", async () => {
    const fetchImpl = respond(CATALOG);
    expect(await seedModelsCatalog(cache, { env: {}, fetchImpl })).toBe(true);
    expect(readFileSync(join(cache, "opencode", "models.json"), "utf8")).toBe(CATALOG);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://models.opencode.ai/api.json",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("leaves no staging file behind", async () => {
    await seedModelsCatalog(cache, { env: {}, fetchImpl: respond(CATALOG) });
    expect(readdirSync(join(cache, "opencode"))).toEqual(["models.json"]);
  });

  it("downloads once and writes the same catalogue into every cache it is asked for", async () => {
    const fetchImpl = respond(CATALOG);
    const other = mkdtempSync(join(tmpdir(), "ih-oc-cache-"));
    try {
      await seedModelsCatalog(cache, { env: {}, fetchImpl });
      await seedModelsCatalog(other, { env: {}, fetchImpl });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(readFileSync(join(other, "opencode", "models.json"), "utf8")).toBe(CATALOG);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it.each([
    ["an HTTP error", () => respond("nope", { status: 503 })],
    ["a body that is not JSON", () => respond("<html>captive portal</html>")],
    ["an empty object", () => respond("{}")],
    ["a JSON array's worth of nothing", () => respond("null")],
    [
      "a network failure",
      () =>
        vi.fn(async () => {
          throw new Error("getaddrinfo ENOTFOUND");
        }) as unknown as typeof fetch,
    ],
  ])("leaves the cache untouched on %s", async (_name, make) => {
    expect(await seedModelsCatalog(cache, { env: {}, fetchImpl: make() })).toBe(false);
    expect(existsSync(join(cache, "opencode"))).toBe(false);
  });

  it.each([["OPENCODE_MODELS_URL"], ["OPENCODE_MODELS_PATH"]])(
    "does not fetch when the operator set %s",
    async (name) => {
      const fetchImpl = respond(CATALOG);
      expect(await seedModelsCatalog(cache, { env: { [name]: "/somewhere" }, fetchImpl })).toBe(
        false,
      );
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it("reports a cache it cannot write instead of throwing", async () => {
    // a regular file where the cache directory should be
    const blocker = join(cache, "blocker");
    writeFileSync(blocker, "");
    expect(await seedModelsCatalog(blocker, { env: {}, fetchImpl: respond(CATALOG) })).toBe(false);
  });
});

describe("openCodeCacheHome", () => {
  it("is XDG_CACHE_HOME when set, else ~/.cache", () => {
    expect(openCodeCacheHome({ XDG_CACHE_HOME: "/xdg" }, "/home/r")).toBe("/xdg");
    expect(openCodeCacheHome({ XDG_CACHE_HOME: "  " }, "/home/r")).toBe("/home/r/.cache");
    expect(openCodeCacheHome({}, "/home/r")).toBe("/home/r/.cache");
  });
});
