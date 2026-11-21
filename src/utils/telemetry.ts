import { randomBytes } from "node:crypto";
import { errorMessage } from "@infraweaver-io/core/errors";
import { PRODUCT_SLUG } from "#app/brand";
import { log } from "#app/utils/cli";
import { liveEnv } from "#app/utils/processEnv";
import { redactSecrets } from "#app/utils/redact";
import packageJson from "#package.json" with { type: "json" };

/**
 * OpenTelemetry trace export over OTLP/HTTP+JSON.
 *
 * WHY HAND-ROLLED. The OTel JS SDK is five runtime packages for what this needs:
 * a span list and one POST. This engine ships as a bundled action into other
 * people's CI, where every added dependency is supply-chain surface a customer
 * inherits — and the whole point of a telemetry seam is that it is off for
 * almost everyone. The wire format is the stable, versioned part of OTel; the
 * SDK is not.
 *
 * WHAT IS DELIBERATELY NOT HERE. Metrics and logs — a run is a trace, and its
 * token/cost totals ride the run span's attributes rather than a second
 * protocol shape. Context propagation from an incoming request — there is no
 * inbound trace; a CI run is the root. Batching across processes — the post
 * step is a separate process, so spans flush at the end of the main run.
 *
 * WHAT NEVER GOES IN A SPAN. Prompt or diff content, tool arguments, findings
 * text, file contents, credentials. Attributes are names, counts, durations and
 * outcomes, chosen at each call site; every string is passed through
 * `redactSecrets` as well, because a collector endpoint is an ordinary network
 * egress and the operator who configured it is not necessarily the person whose
 * secret is in the tree.
 *
 * CONFIGURED BY ENVIRONMENT ONLY. Never from `.infraweaver.yml`: an endpoint
 * readable from the repo under review would let a PR redirect its own run's
 * telemetry.
 *
 * THE LOGGER IMPORT IS `#app/utils/cli`, NOT `#app/utils/log`, and must stay
 * that way. `mcp/shared.ts` imports this module to instrument tool calls, and
 * almost every module graph reaches `mcp/shared.ts` — so anything imported here
 * is imported nearly everywhere. `#app/utils/log` calls `setLogger()` at import
 * time, installing the engine logger into the shared packages; pulling that into
 * suites that mock `#app/utils/cli` broke `@infraweaver-io/core/retry` inside
 * `utils/cloud/cloudReport`, which stopped retrying a 5xx and swallowed the
 * error. Same logger — `utils/cli` re-exports it — but a suite that mocks
 * `#app/utils/cli` then never loads `#app/utils/log` through this module.
 */

/** a finished span, in the shape the encoder needs */
export type TelemetrySpan = {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string | undefined;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Record<string, string | number | boolean>;
  /** OTel status: 1 = OK, 2 = ERROR. Unset spans are reported OK. */
  error?: boolean | undefined;
};

/** how many spans one run may buffer before further ones are counted and dropped */
export const MAX_BUFFERED_SPANS = 2048;

type TelemetryState = {
  endpoint: string;
  headers: Record<string, string>;
  serviceName: string;
  traceId: string;
  spans: TelemetrySpan[];
  dropped: number;
  /**
   * The run span's id, so every other span nests under it without each call
   * site having to thread a parent through.
   *
   * Set by the FIRST span the run opens, which is the run span itself
   * (`main.ts` starts it before any phase). Without this, tool spans arrive as
   * parentless roots and a collector renders the run as dozens of unrelated
   * traces-of-one instead of the tree the docs promise.
   */
  rootSpanId?: string;
};

let state: TelemetryState | null = null;
let initialised = false;

function parseHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const pair of (raw ?? "").split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const key = pair.slice(0, eq).trim();
    const value = percentDecode(pair.slice(eq + 1).trim());
    if (key && value) headers[key] = value;
  }
  return headers;
}

/**
 * The OTel spec percent-encodes header values in `OTEL_EXPORTER_OTLP_HEADERS`,
 * and vendors document it that way (`Authorization=Basic%20<token>`). Sent
 * undecoded, that is a literal `%20` and a 401 on every export. A value that is
 * not valid percent-encoding is kept as written.
 */
function percentDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * The endpoint as it may appear in a job log: userinfo, query and fragment
 * dropped. A collector credential sometimes rides in the URL, and a public
 * repo's job log is public.
 */
function endpointForLog(endpoint: string): string {
  const url = new URL(endpoint);
  return `${url.protocol}//${url.host}${url.pathname}`;
}

/**
 * Resolve the traces endpoint from the standard OTel variables.
 *
 * `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is used verbatim (per spec it already
 * names the signal path); the generic `OTEL_EXPORTER_OTLP_ENDPOINT` gets
 * `/v1/traces` appended. Returns null when telemetry is off, or when the
 * operator asked for a protocol or gave an endpoint this exporter cannot use —
 * which is reported
 * rather than silently downgraded, because a run that thinks it is exporting
 * and is not is worse than one that never tried.
 */
export function resolveTracesEndpoint(
  env: Record<string, string | undefined> = liveEnv(),
): string | null {
  const protocol = env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL ?? env.OTEL_EXPORTER_OTLP_PROTOCOL;
  const signal = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim();
  const generic = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!signal && !generic) return null;
  if (protocol && protocol !== "http/json") {
    log.info(
      `» telemetry disabled — OTEL_EXPORTER_OTLP_PROTOCOL=${protocol} is not supported (this exporter speaks http/json only)`,
    );
    return null;
  }
  const endpoint = signal || `${generic!.replace(/\/+$/, "")}/v1/traces`;
  // Checked here, not left to `fetch`: an unparseable URL only fails at the
  // flush, at debug level, after the job log has already said it was exporting.
  let url: URL | undefined;
  try {
    url = new URL(endpoint);
  } catch {
    url = undefined;
  }
  if (url?.protocol !== "http:" && url?.protocol !== "https:") {
    log.info(
      "» telemetry disabled — the OTLP endpoint is not an absolute http(s) URL (e.g. https://collector:4318)",
    );
    return null;
  }
  // `fetch` refuses a URL with userinfo, and its error message quotes the URL —
  // credentials included — into the debug line the flush writes.
  if (url.username || url.password) {
    log.info(
      "» telemetry disabled — the OTLP endpoint carries credentials; pass them in OTEL_EXPORTER_OTLP_HEADERS instead",
    );
    return null;
  }
  return endpoint;
}

/**
 * Arm the recorder for this run. Idempotent, and a no-op when no endpoint is
 * configured — every span helper below then costs a null check.
 */
export function initTelemetry(env: Record<string, string | undefined> = liveEnv()): void {
  if (initialised) return;
  initialised = true;
  const endpoint = resolveTracesEndpoint(env);
  if (!endpoint) return;
  state = {
    endpoint,
    headers: parseHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
    serviceName: env.OTEL_SERVICE_NAME?.trim() || PRODUCT_SLUG,
    traceId: randomBytes(16).toString("hex"),
    spans: [],
    dropped: 0,
  };
  log.info(`» telemetry enabled — exporting spans to ${endpointForLog(endpoint)}`);
}

/** test seam: forget any armed state so a suite can arm a different environment */
export function resetTelemetryForTest(): void {
  state = null;
  initialised = false;
}

export function telemetryEnabled(): boolean {
  return state !== null;
}

export type SpanHandle = {
  /**
   * Merge attributes onto a span WITHOUT finishing it.
   *
   * Separate from `end` because the code that knows a run's attributes (mode,
   * model, tokens) is not the code that knows whether the run failed — the
   * wrapper that guarantees the span is ended at all sits further out. Folding
   * both into `end` meant whichever ran first fixed the status, and the
   * attribute-setter always ran first, so every failed run exported a span
   * marked OK.
   */
  attr(extra: Record<string, string | number | boolean>): void;
  /** finish the span; extra attributes are merged over the ones it started with */
  end(extra?: Record<string, string | number | boolean>, error?: boolean): void;
  /** id to pass as a child span's parent */
  spanId: string;
};

const NOOP_SPAN: SpanHandle = { attr: () => {}, end: () => {}, spanId: "" };

/**
 * Start a span. Returns a handle whose `end` is safe to call whether or not
 * telemetry is armed, so call sites need no conditionals.
 */
export function startSpan(
  name: string,
  attributes: Record<string, string | number | boolean> = {},
  parentSpanId?: string,
): SpanHandle {
  const armed = state;
  if (!armed) return NOOP_SPAN;
  const startedAt = process.hrtime.bigint();
  const startWall = BigInt(Date.now()) * 1_000_000n;
  const spanId = randomBytes(8).toString("hex");
  // the first span of the run is the run; everything after it nests under that
  // one unless the caller names a different parent.
  armed.rootSpanId ??= spanId;
  const parent = parentSpanId ?? (spanId === armed.rootSpanId ? undefined : armed.rootSpanId);
  // IDEMPOTENT. A second push would put the same span in the trace twice, so
  // the first `end` wins and later ones — with whatever status they carry — are
  // ignored. Attributes that arrive before the end go through `attr`.
  let ended = false;
  const pending: Record<string, string | number | boolean> = { ...attributes };
  return {
    spanId,
    attr(extra) {
      Object.assign(pending, extra);
    },
    end(extra = {}, error = false) {
      if (ended) return;
      ended = true;
      const elapsed = process.hrtime.bigint() - startedAt;
      // The cap is applied when a span ENDS, and the run span always ends last —
      // so a naive check would drop exactly the root and orphan every child it
      // was holding. A parentless span is never dropped: there is one per run,
      // and it is the one that makes the rest a trace instead of a pile.
      if (armed.spans.length >= MAX_BUFFERED_SPANS && parent !== undefined) {
        armed.dropped += 1;
        return;
      }
      armed.spans.push({
        name,
        traceId: armed.traceId,
        spanId,
        parentSpanId: parent,
        startTimeUnixNano: startWall.toString(),
        endTimeUnixNano: (startWall + elapsed).toString(),
        attributes: { ...pending, ...extra },
        error,
      });
    },
  };
}

function encodeAttributes(
  attributes: Record<string, string | number | boolean>,
): Array<Record<string, unknown>> {
  return Object.entries(attributes).map(([key, value]) => {
    if (typeof value === "boolean") return { key, value: { boolValue: value } };
    if (typeof value === "number") {
      return Number.isInteger(value)
        ? { key, value: { intValue: String(value) } }
        : { key, value: { doubleValue: value } };
    }
    return { key, value: { stringValue: redactSecrets(value) } };
  });
}

/**
 * Encode buffered spans as an OTLP/HTTP ExportTraceServiceRequest.
 *
 * Pure, and exported so the wire shape is testable without a collector — the
 * field names here are the contract, and a typo in one of them is a payload a
 * collector rejects with no visible symptom on our side.
 */
export function encodeTraceRequest(
  spans: TelemetrySpan[],
  serviceName: string,
  version = packageJson.version,
): Record<string, unknown> {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: encodeAttributes({ "service.name": serviceName, "service.version": version }),
        },
        scopeSpans: [
          {
            scope: { name: PRODUCT_SLUG, version },
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
              name: s.name,
              // SPAN_KIND_INTERNAL — every span here is work inside this process
              kind: 1,
              startTimeUnixNano: s.startTimeUnixNano,
              endTimeUnixNano: s.endTimeUnixNano,
              attributes: encodeAttributes(s.attributes),
              status: { code: s.error ? 2 : 1 },
            })),
          },
        ],
      },
    ],
  };
}

/** how long the flush may take before the run stops waiting for it */
const FLUSH_TIMEOUT_MS = 5_000;

/**
 * Ship the buffered spans and disarm.
 *
 * Never throws and never fails a run: telemetry is a view, the run is the work.
 * A collector that is down, slow or misconfigured costs a debug line.
 */
export async function flushTelemetry(): Promise<void> {
  const armed = state;
  if (!armed) return;
  state = null;
  if (armed.spans.length === 0) return;
  if (armed.dropped > 0) {
    log.info(
      `» telemetry buffer full — ${armed.dropped} span(s) dropped after ${MAX_BUFFERED_SPANS}`,
    );
  }
  try {
    const response = await fetch(armed.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...armed.headers },
      body: JSON.stringify(encodeTraceRequest(armed.spans, armed.serviceName)),
      signal: AbortSignal.timeout(FLUSH_TIMEOUT_MS),
    });
    if (!response.ok) {
      log.debug(`telemetry export rejected with HTTP ${response.status}`);
      return;
    }
    log.debug(`telemetry exported ${armed.spans.length} span(s)`);
  } catch (err) {
    log.debug(`telemetry export failed: ${errorMessage(err)}`);
  }
}
