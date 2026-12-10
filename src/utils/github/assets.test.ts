import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadAssetsInMarkdown, resetAssetBudget } from "#app/utils/github/assets";

const TOKEN = "ghs_assets_test_token";

type FetchResponseSpec = {
  ok?: boolean;
  status?: number;
  contentType?: string | null;
  body?: string;
};

function makeResponse(spec: FetchResponseSpec = {}): Response {
  const body = spec.body ?? "binary-bytes";
  const headers = new Headers();
  if (spec.contentType) headers.set("content-type", spec.contentType);
  return {
    ok: spec.ok ?? true,
    status: spec.status ?? 200,
    headers,
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  } as unknown as Response;
}

let dir: string;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetAssetBudget();
  dir = mkdtempSync(path.join(tmpdir(), "arkwarden-assets-test-"));
  fetchMock = vi.fn(async () => makeResponse());
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe("downloadAssetsInMarkdown", () => {
  it("returns the markdown unchanged and skips fetch when no asset urls are present", async () => {
    const markdown = "plain text ![alt](https://example.com/image.png) not a github asset";
    const result = await downloadAssetsInMarkdown(markdown, dir, TOKEN);
    expect(result).toBe(markdown);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("downloads a github.com asset with the installation token and rewrites the url", async () => {
    const url = "https://github.com/user-attachments/assets/abc-123";
    fetchMock.mockResolvedValueOnce(makeResponse({ contentType: "image/png", body: "png-data" }));

    const result = await downloadAssetsInMarkdown(`before ![shot](${url}) after`, dir, TOKEN);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(calledUrl).toBe(url);
    expect(init.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });

    expect(result).not.toContain(url);
    const localPathMatch = /!\[shot\]\((.+)\)/.exec(result);
    expect(localPathMatch).not.toBeNull();
    const localPath = localPathMatch?.[1] ?? "";
    expect(localPath.startsWith(path.join(dir, "assets"))).toBe(true);
    expect(localPath.endsWith(".png")).toBe(true);
    expect(readFileSync(localPath, "utf-8")).toBe("png-data");
  });

  it("fetches signed CDN urls WITHOUT an Authorization header", async () => {
    const url = "https://private-user-images.githubusercontent.com/1/2.png?jwt=sig";
    await downloadAssetsInMarkdown(`![cdn](${url})`, dir, TOKEN);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toEqual({});
  });

  it("extracts urls from html <img> tags and owner/repo asset paths", async () => {
    const url = "https://github.com/octo/repo/assets/99/deadbeef.gif";
    const markdown = `<p><img alt="x" src="${url}"></p>`;
    const result = await downloadAssetsInMarkdown(markdown, dir, TOKEN);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).not.toContain(url);
  });

  it("downloads each unique url once and rewrites every occurrence", async () => {
    const url = "https://github.com/user-attachments/assets/dup-1.png";
    const markdown = `![a](${url})\n![b](${url})\n<img src="${url}">`;
    const result = await downloadAssetsInMarkdown(markdown, dir, TOKEN);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).not.toContain(url);
  });

  it("leaves the url untouched when the download responds non-ok", async () => {
    const url = "https://github.com/user-attachments/assets/missing.png";
    fetchMock.mockResolvedValueOnce(makeResponse({ ok: false, status: 404 }));

    const result = await downloadAssetsInMarkdown(`![x](${url})`, dir, TOKEN);
    expect(result).toContain(url);
  });

  it("leaves the url untouched when fetch throws", async () => {
    const url = "https://github.com/user-attachments/assets/error.png";
    fetchMock.mockRejectedValueOnce(new Error("network down"));

    const result = await downloadAssetsInMarkdown(`![x](${url})`, dir, TOKEN);
    expect(result).toContain(url);
  });

  it("downloads concurrently rather than one after another", async () => {
    // Serially, eight assets cost the SUM of eight fetches before the agent can
    // start. Assert overlap directly: at least two fetches must be in flight at
    // the same moment.
    let inFlight = 0;
    let peak = 0;
    fetchMock.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return makeResponse();
    });

    const urls = Array.from(
      { length: 8 },
      (_, i) => `https://github.com/user-attachments/assets/concurrent-${i}.png`,
    );
    await downloadAssetsInMarkdown(urls.map((u) => `![a](${u})`).join("\n"), dir, TOKEN);

    expect(fetchMock).toHaveBeenCalledTimes(8);
    expect(peak).toBeGreaterThan(1);
  });

  it("bounds how many downloads run at once", async () => {
    let inFlight = 0;
    let peak = 0;
    fetchMock.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return makeResponse();
    });

    const urls = Array.from(
      { length: 25 },
      (_, i) => `https://github.com/user-attachments/assets/bounded-${i}.png`,
    );
    await downloadAssetsInMarkdown(urls.map((u) => `![a](${u})`).join("\n"), dir, TOKEN);

    expect(peak).toBeLessThanOrEqual(5);
  });

  it("rewrites a url that is a strict PREFIX of another without corrupting it", async () => {
    // `.../a.png` is a prefix of `.../a.png.png`. Replacing the shorter one first
    // would leave the longer url half-rewritten, pointing at a file that is not
    // there. Longest-match-first keeps both intact.
    const short = "https://github.com/user-attachments/assets/a.png";
    const long = "https://github.com/user-attachments/assets/a.png.png";
    const markdown = `![s](${short})\n![l](${long})`;

    const result = await downloadAssetsInMarkdown(markdown, dir, TOKEN);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result).not.toContain("user-attachments");
    // Two distinct urls hash to two distinct local files; neither is a fragment
    // of the other's path.
    const rewritten = [...result.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]!);
    expect(rewritten).toHaveLength(2);
    expect(rewritten[0]).not.toBe(rewritten[1]);
  });

  it("leaves a failed download's url alone while rewriting the ones that succeeded", async () => {
    const ok = "https://github.com/user-attachments/assets/ok.png";
    const bad = "https://github.com/user-attachments/assets/bad.png";
    fetchMock.mockImplementation(async (input: string) =>
      String(input).includes("bad.png") ? makeResponse({ ok: false, status: 500 }) : makeResponse(),
    );

    const result = await downloadAssetsInMarkdown(`![o](${ok})\n![b](${bad})`, dir, TOKEN);

    expect(result).toContain(bad);
    expect(result).not.toContain(ok);
  });
});

describe("extension resolution", () => {
  async function localPathFor(url: string, contentType: string | null): Promise<string> {
    fetchMock.mockResolvedValueOnce(makeResponse({ contentType }));
    const result = await downloadAssetsInMarkdown(`![x](${url})`, dir, TOKEN);
    const match = /!\[x\]\((.+)\)/.exec(result);
    expect(match).not.toBeNull();
    return match?.[1] ?? "";
  }

  const base = "https://github.com/user-attachments/assets";

  it("keeps a whitelisted extension from the url path", async () => {
    expect(await localPathFor(`${base}/clip.webm`, null)).toMatch(/\.webm$/);
  });

  it("normalizes .jpeg in the url path to .jpg", async () => {
    expect(await localPathFor(`${base}/photo.jpeg`, null)).toMatch(/\.jpg$/);
  });

  it.each([
    ["image/jpeg", ".jpg"],
    ["image/gif", ".gif"],
    ["image/webp", ".webp"],
    ["image/svg+xml", ".svg"],
    ["video/mp4", ".mp4"],
    ["video/quicktime", ".mov"],
    ["video/webm", ".webm"],
  ])("derives %s from the response content-type as %s", async (contentType, ext) => {
    const localPath = await localPathFor(`${base}/raw-${ext.slice(1)}`, contentType);
    expect(localPath.endsWith(ext)).toBe(true);
  });

  it("defaults to .png when neither path nor content-type resolve", async () => {
    expect(await localPathFor(`${base}/opaque-blob`, "application/octet-stream")).toMatch(/\.png$/);
  });

  it("defaults to .png when the response has no content-type header at all", async () => {
    expect(await localPathFor(`${base}/headerless-blob`, null)).toMatch(/\.png$/);
  });

  it("does not send the installation token to an arbitrary owner/repo assets path", async () => {
    const url = "https://github.com/attacker/repo/assets/99/deadbeef.gif";
    await downloadAssetsInMarkdown(`![x](${url})`, dir, TOKEN);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toEqual({});
  });

  it.each([
    "https://github.com/user-attachments/assets/../../attacker/repo/assets/x.png",
    "https://github.com/user-attachments/assets/%2e%2e/%2E%2E/attacker/repo/assets/x.png",
    "https://github.com/user-attachments/assets/.%2e/..%2F/attacker/x.png",
  ])(
    "never sends the token on a dot-segment path that escapes user-attachments: %s",
    async (url) => {
      await downloadAssetsInMarkdown(`![x](${url})`, dir, TOKEN);
      for (const [, init] of fetchMock.mock.calls as [string, RequestInit][]) {
        expect(init.headers).toEqual({});
      }
      for (const [called] of fetchMock.mock.calls as [string, RequestInit][]) {
        expect(new URL(called).pathname.startsWith("/user-attachments/assets/")).toBe(true);
      }
    },
  );

  it("downloads at most 20 assets from one body", async () => {
    const urls = Array.from(
      { length: 30 },
      (_, i) => `https://camo.githubusercontent.com/hash${i}/x.png`,
    );
    const result = await downloadAssetsInMarkdown(
      urls.map((u) => `![a](${u})`).join("\n"),
      dir,
      TOKEN,
    );
    expect(fetchMock).toHaveBeenCalledTimes(20);
    expect(result).toContain(urls[29]!);
    expect(result).not.toContain(urls[0]!);
  });

  it("stops downloading once the per-run asset count is spent", async () => {
    for (let b = 0; b < 3; b++) {
      const urls = Array.from(
        { length: 20 },
        (_, i) => `https://camo.githubusercontent.com/b${b}h${i}/x.png`,
      );
      await downloadAssetsInMarkdown(urls.map((u) => `![a](${u})`).join("\n"), dir, TOKEN);
    }
    expect(fetchMock).toHaveBeenCalledTimes(60);
    fetchMock.mockClear();
    const extra = "https://camo.githubusercontent.com/extra/x.png";
    const result = await downloadAssetsInMarkdown(`![a](${extra})`, dir, TOKEN);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toContain(extra);
  });

  it("refuses an asset once the per-run byte budget is spent", async () => {
    const chunk = new Uint8Array(45 * 1024 * 1024);
    fetchMock.mockImplementation(
      async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers(),
          arrayBuffer: async () => chunk.buffer.slice(0),
        }) as unknown as Response,
    );
    const outputs: string[] = [];
    const urls = Array.from(
      { length: 5 },
      (_, i) => `https://camo.githubusercontent.com/big${i}/x.png`,
    );
    for (const u of urls) outputs.push(await downloadAssetsInMarkdown(`![a](${u})`, dir, TOKEN));
    // 4 x 45 MiB fits in 200 MiB; the 5th does not
    expect(outputs.slice(0, 4).every((o, i) => !o.includes(urls[i]!))).toBe(true);
    expect(outputs[4]).toContain(urls[4]!);
  });
});
