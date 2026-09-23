import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "#app/utils/cli";
import {
  encodeTraceRequest,
  flushTelemetry,
  initTelemetry,
  MAX_BUFFERED_SPANS,
  resetTelemetryForTest,
  resolveTracesEndpoint,
  startSpan,
  type TelemetrySpan,
  telemetryEnabled,
} from "#app/utils/telemetry";

const span = (over: Partial<TelemetrySpan> = {}): TelemetrySpan => ({
  name: "tool terraform_scan",
  traceId: "a".repeat(32),
  spanId: "b".repeat(16),
  startTimeUnixNano: "1000000",
  endTimeUnixNano: "2000000",
  attributes: {},
  ...over,
});

beforeEach(() => {
  resetTelemetryForTest();
});

afterEach(() => {
  resetTelemetryForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("resolveTracesEndpoint", () => {
  it("is off when neither endpoint variable is set", () => {
    expect(resolveTracesEndpoint({})).toBeNull();
  });

  it("appends the signal path to the generic endpoint", () => {
    expect(resolveTracesEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://c:4318" })).toBe(
      "https://c:4318/v1/traces",
    );
  });

  it("does not double the path on a trailing slash", () => {
    expect(resolveTracesEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://c:4318/" })).toBe(
      "https://c:4318/v1/traces",
    );
  });

  it("uses the traces-specific endpoint verbatim", () => {
    expect(
      resolveTracesEndpoint({
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://c/otlp/traces",
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://ignored:4318",
      }),
    ).toBe("https://c/otlp/traces");
  });

  // a run that believes it is exporting and is not is worse than one that never
  // tried, so an unsupported protocol turns telemetry OFF rather than sending
  // JSON to a collector expecting something else
  it("refuses a protocol this exporter cannot speak", () => {
    for (const protocol of ["grpc", "http/protobuf"]) {
      expect(
        resolveTracesEndpoint({
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://c:4318",
          OTEL_EXPORTER_OTLP_PROTOCOL: protocol,
        }),
      ).toBeNull();
    }
  });

  // an unusable URL used to arm telemetry, log "exporting", and then fail only at
  // the flush — at debug level, where nobody looks
  it("refuses an endpoint that is not an absolute http(s) URL", () => {
    for (const endpoint of ["collector:4318", "localhost:4318", "not a url", "ftp://c/x"]) {
      expect(resolveTracesEndpoint({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint })).toBeNull();
    }
  });

  // fetch rejects userinfo URLs with an error message that quotes the URL,
  // credentials included, into the flush's debug line
  it("refuses an endpoint that carries credentials in the URL", () => {
    expect(
      resolveTracesEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://user:s3cret@c:4318" }),
    ).toBeNull();
  });

  it("accepts an explicit http/json", () => {
    expect(
      resolveTracesEndpoint({
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://c:4318",
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      }),
    ).toBe("https://c:4318/v1/traces");
  });
});

describe("initTelemetry", () => {
  it("stays off with no endpoint, and every span helper is a no-op", () => {
    initTelemetry({});
    expect(telemetryEnabled()).toBe(false);
    // must not throw, and must not need a conditional at the call site
    expect(() => startSpan("tool x").end()).not.toThrow();
  });

  it("arms when an endpoint is configured", () => {
    initTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://c:4318" });
    expect(telemetryEnabled()).toBe(true);
  });

  // a public repo's job log is public, and some collectors take a key in the query
  it("keeps the query string out of the job log", () => {
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    initTelemetry({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://c/v1/traces?api-key=s3cret" });
    expect(telemetryEnabled()).toBe(true);
    const logged = info.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain("https://c/v1/traces");
    expect(logged).not.toContain("s3cret");
  });
});

describe("encodeTraceRequest", () => {
  it("emits the OTLP envelope with the service resource", () => {
    const body = encodeTraceRequest([span()], "infraweaver", "1.2.3") as {
      resourceSpans: Array<{
        resource: { attributes: Array<{ key: string; value: { stringValue: string } }> };
        scopeSpans: Array<{ spans: Array<Record<string, unknown>> }>;
      }>;
    };
    expect(body.resourceSpans[0]?.resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "infraweaver" } },
      { key: "service.version", value: { stringValue: "1.2.3" } },
    ]);
    const encoded = body.resourceSpans[0]?.scopeSpans[0]?.spans[0];
    expect(encoded).toMatchObject({
      name: "tool terraform_scan",
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      kind: 1,
      startTimeUnixNano: "1000000",
      endTimeUnixNano: "2000000",
      status: { code: 1 },
    });
    // no parent on a root span, rather than an empty string the collector rejects
    expect(encoded).not.toHaveProperty("parentSpanId");
  });

  it("marks an errored span with the OTel ERROR status", () => {
    const body = encodeTraceRequest([span({ error: true })], "s") as {
      resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ status: { code: number } }> }> }>;
    };
    expect(body.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.status.code).toBe(2);
  });

  it("types attribute values the way the protocol requires", () => {
    const body = encodeTraceRequest(
      [
        span({
          attributes: { "tool.name": "scan", "tool.mutates": false, count: 7, ratio: 0.5 },
        }),
      ],
      "s",
    ) as {
      resourceSpans: Array<{
        scopeSpans: Array<{ spans: Array<{ attributes: Array<Record<string, unknown>> }> }>;
      }>;
    };
    expect(body.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes).toEqual([
      { key: "tool.name", value: { stringValue: "scan" } },
      { key: "tool.mutates", value: { boolValue: false } },
      // ints go out as strings — OTLP/JSON encodes int64 that way
      { key: "count", value: { intValue: "7" } },
      { key: "ratio", value: { doubleValue: 0.5 } },
    ]);
  });

  // a collector endpoint is ordinary network egress, and the operator who
  // configured it is not necessarily the person whose secret is in the tree
  it("redacts a secret that reached an attribute value", () => {
    const body = JSON.stringify(
      encodeTraceRequest([span({ attributes: { x: "ghs_0123456789abcdefABCDEF" } })], "s"),
    );
    expect(body).not.toContain("ghs_0123456789abcdefABCDEF");
    expect(body).toContain("ghs_***");
  });
});

describe("startSpan and flushTelemetry", () => {
  it("posts the buffered spans to the configured endpoint", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    initTelemetry({
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://c:4318",
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer t, x-tenant = acme",
    });

    startSpan("tool a", { "tool.name": "a" }).end();
    startSpan("tool b").end({}, true);
    await flushTelemetry();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://c:4318/v1/traces");
    expect(init.headers).toMatchObject({
      "content-type": "application/json",
      authorization: "Bearer t",
      "x-tenant": "acme",
    });
    const sent = JSON.parse(init.body as string) as {
      resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string }> }> }>;
    };
    expect(sent.resourceSpans[0]?.scopeSpans[0]?.spans.map((s) => s.name)).toEqual([
      "tool a",
      "tool b",
    ]);
  });

  // the run's attributes are attached by the work that knows them; the status is
  // recorded by the wrapper that knows whether the run failed. Folding both into
  // `end` made the first caller win, and that was always the attribute-setter —
  // so every failed run exported a span marked OK.
  it("keeps attributes and status separable, and records the span once", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    initTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://c:4318" });
    const span = startSpan("infraweaver run");
    span.attr({ "run.mode": "Review" });
    span.end({}, true);
    span.end({}, false);
    await flushTelemetry();
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    ) as {
      resourceSpans: Array<{
        scopeSpans: Array<{
          spans: Array<{ status: { code: number }; attributes: Array<{ key: string }> }>;
        }>;
      }>;
    };
    const spans = body.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
    expect(spans).toHaveLength(1);
    // the attribute survived without ending the span…
    expect(spans[0]?.attributes.map((a) => a.key)).toContain("run.mode");
    // …and the FAILURE status is the one recorded, not overwritten by a later end
    expect(spans[0]?.status.code).toBe(2);
  });

  // the OTel spec percent-encodes header values, and vendors document the
  // variable that way; sent raw, `Basic%20…` is a 401 on every export
  it("percent-decodes header values, and keeps one that is not valid encoding", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    initTelemetry({
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://c:4318",
      OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Basic%20dXNlcjpwYXNz,x-ratio=100%",
    });
    startSpan("tool a").end();
    await flushTelemetry();
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.headers).toMatchObject({
      Authorization: "Basic dXNlcjpwYXNz",
      "x-ratio": "100%",
    });
  });

  it("sends nothing when no span was recorded", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    initTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://c:4318" });
    await flushTelemetry();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not call the network at all when telemetry is off", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    initTelemetry({});
    startSpan("tool a").end();
    await flushTelemetry();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // telemetry is a view; the run is the work
  it("swallows a collector that rejects the payload", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 415 })),
    );
    initTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://c:4318" });
    startSpan("tool a").end();
    await expect(flushTelemetry()).resolves.toBeUndefined();
  });

  it("swallows a collector that is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );
    initTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://c:4318" });
    startSpan("tool a").end();
    await expect(flushTelemetry()).resolves.toBeUndefined();
  });

  it("disarms after a flush, so a second flush is a no-op", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    initTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://c:4318" });
    startSpan("tool a").end();
    await flushTelemetry();
    await flushTelemetry();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // the cap is applied when a span ENDS and the run span always ends last, so a
  // naive check drops exactly the root and orphans every child it was holding
  it("never drops the run span to the buffer cap", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    initTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://c:4318" });
    const run = startSpan("infraweaver run");
    for (let i = 0; i < MAX_BUFFERED_SPANS + 5; i++) startSpan(`tool ${i}`).end();
    run.end();
    await flushTelemetry();
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    ) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string }> }> }> };
    const spans = body.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
    expect(spans.map((s) => s.name)).toContain("infraweaver run");
  });

  it("caps the buffer instead of growing without bound", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    initTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://c:4318" });
    for (let i = 0; i < MAX_BUFFERED_SPANS + 5; i++) startSpan(`tool ${i}`).end();
    await flushTelemetry();
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    ) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: unknown[] }> }> };
    expect(body.resourceSpans[0]?.scopeSpans[0]?.spans).toHaveLength(MAX_BUFFERED_SPANS);
  });

  // the docs promise "a child span per MCP tool call"; without an implicit
  // parent every tool span arrives as its own parentless root and a collector
  // renders one run as dozens of unrelated traces-of-one
  it("nests later spans under the run span with no parent threaded through", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    initTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://c:4318" });
    const run = startSpan("infraweaver run");
    startSpan("tool a").end();
    startSpan("tool b").end();
    run.end();
    await flushTelemetry();
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    ) as {
      resourceSpans: Array<{
        scopeSpans: Array<{ spans: Array<{ name: string; parentSpanId?: string }> }>;
      }>;
    };
    const spans = body.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
    expect(spans.find((s) => s.name === "tool a")?.parentSpanId).toBe(run.spanId);
    expect(spans.find((s) => s.name === "tool b")?.parentSpanId).toBe(run.spanId);
    // the run itself is the root and must have no parent
    expect(spans.find((s) => s.name === "infraweaver run")).not.toHaveProperty("parentSpanId");
  });

  it("nests a child span under the parent it was given", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    initTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://c:4318" });
    const parent = startSpan("infraweaver run");
    startSpan("tool a", {}, parent.spanId).end();
    parent.end();
    await flushTelemetry();
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    ) as {
      resourceSpans: Array<{
        scopeSpans: Array<{
          spans: Array<{ name: string; parentSpanId?: string; traceId: string }>;
        }>;
      }>;
    };
    const spans = body.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
    const child = spans.find((s) => s.name === "tool a");
    const root = spans.find((s) => s.name === "infraweaver run");
    expect(child?.parentSpanId).toBe(parent.spanId);
    // one trace per run
    expect(child?.traceId).toBe(root?.traceId);
  });
});
