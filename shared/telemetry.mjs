// OpenTelemetry tracing for the gateway and Host. It is off unless
// HOST_OTEL_TRACES_FILE names a file; only then is the OpenTelemetry SDK
// loaded. When on, every MCP request that the SDK v2 sends or answers becomes
// a span, written to that file as one JSON object per line. The trace context
// travels from the gateway to Host in each request's _meta (W3C traceparent),
// so a call's spans on both sides share one trace id.
import fs from "node:fs";
import path from "node:path";
import { trace } from "@opentelemetry/api";
import { OPERATOR_ROOT } from "./operator-root.mjs";

/** HOST_OTEL_TRACES_FILE, a relative path taken from the operator root. */
export function telemetryFile(env = process.env) {
  const value = String(env.HOST_OTEL_TRACES_FILE ?? "").trim();
  return value ? path.resolve(OPERATOR_ROOT, value) : "";
}

export function telemetryEnabled(env = process.env) {
  return Boolean(telemetryFile(env));
}

/** The SDK v2 option that turns its MCP spans on, when tracing is on. */
export function mcpTelemetryOptions(env = process.env) {
  return telemetryEnabled(env) ? { openTelemetry: true } : {};
}

/** The trace id of the span the caller runs in, or "" when there is none. */
export function currentTraceId() {
  const context = trace.getActiveSpan()?.spanContext();
  return context && trace.isSpanContextValid(context) ? context.traceId : "";
}

const SPAN_KINDS = ["internal", "server", "client", "producer", "consumer"];

function spanRecord(serviceName, span, hrTimeToMilliseconds) {
  const context = span.spanContext();
  return {
    service: serviceName,
    name: span.name,
    kind: SPAN_KINDS[span.kind] ?? span.kind,
    traceId: context.traceId,
    spanId: context.spanId,
    parentSpanId: span.parentSpanContext?.spanId ?? span.parentSpanId ?? null,
    start: new Date(hrTimeToMilliseconds(span.startTime)).toISOString(),
    ms: hrTimeToMilliseconds(span.duration),
    status: span.status,
    attributes: span.attributes,
  };
}

let started = null;

/**
 * Register the OpenTelemetry SDK for this process, once, when tracing is on.
 * Only W3C trace context is propagated: baggage would reach every MCP server
 * called, third-party ones included.
 */
export function startTelemetry({ serviceName, env = process.env } = {}) {
  const file = telemetryFile(env);
  if (!file) return Promise.resolve(null);
  started ??= (async () => {
    const [{ context, propagation }, { SimpleSpanProcessor, TracerProvider }, { AsyncLocalStorageContextManager }, core] =
      await Promise.all([
        import("@opentelemetry/api"),
        import("@opentelemetry/sdk-trace"),
        import("@opentelemetry/context-async-hooks"),
        import("@opentelemetry/core"),
      ]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const exporter = {
      export(spans, done) {
        const lines = spans.map((span) => JSON.stringify(spanRecord(serviceName, span, core.hrTimeToMilliseconds)));
        fs.appendFile(file, lines.join("\n") + "\n", (error) =>
          done(error ? { code: core.ExportResultCode.FAILED, error } : { code: core.ExportResultCode.SUCCESS }));
      },
      async shutdown() {},
    };
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    propagation.setGlobalPropagator(new core.W3CTraceContextPropagator());
    trace.setGlobalTracerProvider(provider);
    return { file, provider };
  })();
  return started;
}
