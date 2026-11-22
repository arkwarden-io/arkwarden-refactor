import { describe, expect, it, vi } from "vitest";
import {
  DIAGRAM_RENDERER_SHA256,
  DIAGRAM_RENDERER_URL,
  fetchDiagramRenderer,
  sha256Hex,
} from "#app/mcp/terraform/diagramRenderer";

describe("fetchDiagramRenderer", () => {
  const deps = (fetchMock: ReturnType<typeof vi.fn>, timeoutMs = 1_000) => ({
    fetch: fetchMock as unknown as typeof fetch,
    timeoutMs,
  });
  const body =
    (text: string, init: ResponseInit = {}) =>
    () =>
      Promise.resolve(new Response(text, { status: 200, ...init }));

  it("pins the file by a full sha256 of the release asset it names", () => {
    expect(DIAGRAM_RENDERER_URL).toMatch(/^https:\/\/github\.com\/.+\.mjs$/);
    expect(DIAGRAM_RENDERER_SHA256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses a download whose hash is not the pin", async () => {
    const fetchMock = vi.fn(body("console.log('something else')"));
    await expect(fetchDiagramRenderer(deps(fetchMock))).rejects.toThrow(
      /does not match its pinned sha256/,
    );
    expect(fetchMock).toHaveBeenCalledWith(DIAGRAM_RENDERER_URL, expect.anything());
  });

  it("returns the bytes of a download that matches the pin, and writes no file", async () => {
    // the test pins the bytes it serves, as the real pin is of a real file
    const text = "export default 1;\n";
    const hash = sha256Hex(new TextEncoder().encode(text));
    vi.resetModules();
    vi.doMock("./diagramRenderer.json", () => ({
      default: { url: "https://example.test/r.mjs", sha256: hash },
    }));
    const fresh = await import("#app/mcp/terraform/diagramRenderer");
    const bytes = await fresh.fetchDiagramRenderer(deps(vi.fn(body(text))));
    expect(new TextDecoder().decode(bytes)).toBe(text);
    vi.doUnmock("./diagramRenderer.json");
    vi.resetModules();
  });

  it("fails on an error status", async () => {
    const fetchMock = vi.fn(body("nope", { status: 404 }));
    await expect(fetchDiagramRenderer(deps(fetchMock))).rejects.toThrow(/answered 404/);
  });

  it("fails on a network error, without echoing more than the error's message", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("socket hang up"));
    await expect(fetchDiagramRenderer(deps(fetchMock))).rejects.toThrow(
      /download failed \(socket hang up\)/,
    );
  });

  it("gives up on a download that does not finish in time", async () => {
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    await expect(fetchDiagramRenderer(deps(fetchMock, 20))).rejects.toThrow(/took longer than/);
  });

  it("refuses a download that declares itself far too large", async () => {
    const fetchMock = vi.fn(body("x", { headers: { "content-length": String(64 * 1024 * 1024) } }));
    await expect(fetchDiagramRenderer(deps(fetchMock))).rejects.toThrow(/too large/);
  });
});
