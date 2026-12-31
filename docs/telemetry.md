# Telemetry — OpenTelemetry traces

ArkWarden can export one OpenTelemetry trace per run: where the time went, which tools the agent
called, and what the run cost. It is **off** unless you point it at a collector, and it never leaves
the runner when it is off.

Source of truth: [`src/utils/telemetry.ts`](../src/utils/telemetry.ts).

## Turn it on

Set a collector endpoint in the `env:` block of the ArkWarden step. Nothing else is required.

Put these variables on the **step**, not the job. Only this process reads them, and a collector
credential in job-level `env:` is handed to every other step in the job — `actions/checkout`
included — for no benefit.

```yaml
- uses: arkwarden-io/arkwarden-refactor@v0.2.24 # x-release-please-version
  env:
    OTEL_EXPORTER_OTLP_ENDPOINT: https://otel.example.internal:4318
  with:
    mode: assess
```

With authentication, and a service name of your choosing:

```yaml
  env:
    OTEL_EXPORTER_OTLP_ENDPOINT: https://otel.example.internal:4318
    OTEL_EXPORTER_OTLP_HEADERS: authorization=Bearer ${{ secrets.OTEL_TOKEN }}
    OTEL_SERVICE_NAME: arkwarden-ci
```

## Configuration

All of it is standard OpenTelemetry environment configuration. There is no action input and no
`.arkwarden.yml` key — see [Why environment only](#why-environment-only).

| Variable | Effect |
| --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Collector base URL. `/v1/traces` is appended. Setting it (or the traces-specific one below) is what turns telemetry on. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Full traces URL, used verbatim. Wins over the base URL above — use it when your collector does not sit at the conventional path. |
| `OTEL_EXPORTER_OTLP_HEADERS` | Collector auth and routing, as `k=v,k2=v2`. Whitespace around keys and values is trimmed, and values are percent-decoded as the OpenTelemetry spec defines (`Authorization=Basic%20…`). |
| `OTEL_SERVICE_NAME` | `service.name` on the exported resource. Defaults to `arkwarden`. |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | Only `http/json` is supported. Any other value **turns telemetry off** — see below. |
| `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` | The traces-specific form of the same setting. |

### Only `http/json`

The exporter speaks OTLP over HTTP with a JSON body, and nothing else. If you set
`OTEL_EXPORTER_OTLP_PROTOCOL=grpc` or `http/protobuf`, ArkWarden **disables telemetry and says so in
the job log** rather than sending a payload your collector would reject:

```text
» telemetry disabled — OTEL_EXPORTER_OTLP_PROTOCOL=grpc is not supported (this exporter speaks http/json only)
```

That is deliberate. A run that believes it is exporting and is not is worse than one that never
tried: you would build a dashboard on a feed that is quietly empty.

The OpenTelemetry Collector accepts JSON on its OTLP HTTP receiver out of the box, so in practice
this only matters if you have pinned the protocol for other exporters in the same workflow. Leave the
variable unset and it works.

The same rule covers the endpoint itself: one that is not an absolute `http(s)://` URL, or that
carries credentials in the URL (`https://user:pass@…`), turns telemetry off with a line in the job
log. Put collector credentials in `OTEL_EXPORTER_OTLP_HEADERS`. The job log shows the endpoint
without its query string.

### Why there is no SDK

The exporter is about two hundred lines and has **no dependencies**. ArkWarden ships as a bundled
action into other people's CI, so every runtime dependency is supply-chain surface a customer
inherits — and a telemetry seam is off for almost everyone who installs it. The OTLP wire format is
the stable, versioned part of OpenTelemetry; the SDK is not.

## What is exported

One trace per run. All spans share that run's trace id.

| Span | When | Attributes |
| --- | --- | --- |
| `arkwarden run` | The whole run, success or failure | `run.mode`, `run.model`, `run.tokens`, `run.cost_usd` |
| `tool <name>` | Each MCP tool call the agent makes | `tool.name`, `tool.mutates` |

Notes on the attributes:

- **`run.mode`** is the mode that actually ran — the `select_mode` choice on an unpinned run, the
  `mode:` input otherwise, or `unpinned` if the run never got that far. A run that fails during
  setup — before the agent is started — exports the run span with none of the `run.*` attributes.
- **`run.model`** is the `model:` input, or `auto` when the run resolved one itself.
- **`run.tokens`** and **`run.cost_usd`** are the aggregated totals across every agent invocation,
  the same numbers the run reports to the Cloud and to the job summary. Both are omitted rather than
  reported as zero when the agent never returned usage — a run that crashed before the model
  answered should not look free.
- **`tool.mutates`** is the tool's `mutates` flag, the same one the subagent deny set is derived
  from. It makes "how many state-changing calls did this run make" answerable from the trace.
- A span's OTel status is `ERROR` when the tool call — or, for the run span, the run — failed, `OK`
  otherwise.

Spans are buffered in memory and shipped **once**, at the end of the main step. There is no
streaming and no batching across processes: the action's post step is a separate process and would
find an empty buffer, so nothing from it appears in the trace.

## What is never exported

Telemetry carries names, counts, durations and outcomes. It does **not** carry:

- prompt or completion text
- the diff, file contents, or any code
- tool arguments or tool results
- finding text, rule descriptions, or review comments
- credentials of any kind

Every string attribute additionally passes through the same secret redaction as the job log
([`src/utils/redact.ts`](../src/utils/redact.ts)), so a token that reached an attribute by accident
is masked before it is serialised. A collector endpoint is ordinary network egress, and the operator
who configured it is not necessarily the person whose secret is in the tree.

### Why environment only

There is deliberately no `.arkwarden.yml` key for the endpoint. Repository configuration is
authored by whoever opens a pull request, and a pull request that could name the collector could
redirect its own run's telemetry to a host it controls. Environment variables come from the workflow
file. A pull request can edit that file too, but a pull request that rewrites its own workflow
already controls the whole job — including every step and, on a same-repository branch, its
secrets — so reading the endpoint from there adds nothing an attacker did not already have, whereas
a config key would hand the collector to anyone who can edit a YAML file the scan reads. The same
reasoning governs the other run-shape settings — see
[Configuration](configuration.md#arkwardenyml-on-a-pull-request-gate-keys-come-from-the-base-ref).

## Failure is silent by design

Export is best-effort and bounded:

- a collector that is down, slow, or rejects the payload costs a `debug`-level log line and nothing
  else — the run's result is never affected
- the POST is abandoned after 5 seconds, so a hanging collector cannot hold the runner
- at most 2048 spans are buffered per run; beyond that, further spans are counted and dropped, and
  the count is reported in the job log

Telemetry is a view. The run is the work, and the run never waits on the view.

## Checking it works

Run a collector locally and point a `workflow_dispatch` run at it. The
[OpenTelemetry Collector](https://opentelemetry.io/docs/collector/) with a debug exporter is enough:

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
exporters:
  debug:
    verbosity: detailed
service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [debug]
```

Two lines in the job log tell you the state. On arming:

```text
» telemetry enabled — exporting spans to https://otel.example.internal:4318/v1/traces
```

If that line is absent, no endpoint was resolved — check the variable is in `env:`, not `with:`. If
the line is present but your collector shows nothing, re-run with
`ACTIONS_STEP_DEBUG` enabled: the export result is logged at debug level, including the HTTP status
when the collector rejected the payload.

## Related

- [Configuration](configuration.md) — every other knob, and which ones a pull request can and cannot
  set.
- [Security model](security-model.md) — the trust boundaries this page's egress rules follow from.
- [`examples/telemetry.yml`](../examples/telemetry.yml) — a copy-pasteable workflow.
