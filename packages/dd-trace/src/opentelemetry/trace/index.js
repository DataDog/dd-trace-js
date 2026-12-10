'use strict'

const { VERSION } = require('../../../../../version')
const { SDK_OTLP_EXPORT_KEY, SDK_SEMANTICS_KEY } = require('../../constants')
const { registerResourceAttributeRefresh } = require('../resource-attributes')
const OtlpHttpTraceExporter = require('./otlp_http_trace_exporter')

/**
 * @typedef {import('../../config/config-base')} Config
 * @typedef {import('../../opentracing/tracer')} DatadogTracer
 */

/**
 * OpenTelemetry Trace Export for dd-trace-js
 *
 * This module provides OTLP trace export support that integrates with
 * the existing Datadog tracing pipeline. When enabled, the OTLP exporter
 * replaces the default Datadog Agent exporter at tracer initialization time.
 *
 * Key Components:
 * - OtlpHttpTraceExporter: Exports spans via OTLP over HTTP/JSON or HTTP/protobuf (port 4318)
 * - OtlpTraceTransformer: Transforms DD-formatted spans to OTLP JSON or protobuf format
 *
 * When enabled, traces are exported exclusively via OTLP. The original
 * Datadog Agent exporter is replaced.
 *
 * @package
 */

/**
 * Builds resource attributes from the tracer configuration.
 *
 * @param {Config} config - Tracer configuration instance
 * @returns {import('@opentelemetry/api').Attributes} Resource attributes
 */
function buildResourceAttributes (config) {
  const resourceAttributes = {
    'service.name': config.serviceIdentity.DD_SERVICE,
    'telemetry.sdk.name': 'datadog',
    'telemetry.sdk.version': VERSION,
    'telemetry.sdk.language': 'nodejs',
  }

  if (config.serviceIdentity.DD_ENV) resourceAttributes['deployment.environment.name'] = config.serviceIdentity.DD_ENV
  if (config.serviceIdentity.DD_VERSION) resourceAttributes['service.version'] = config.serviceIdentity.DD_VERSION

  const { service, version, env, ...filteredTags } = config.serviceIdentity.DD_TAGS
  Object.assign(resourceAttributes, filteredTags)

  // Tracer-owned adoption markers; set after the global tags so a user tag can't contradict them.
  resourceAttributes[SDK_OTLP_EXPORT_KEY] = 'true'
  resourceAttributes[SDK_SEMANTICS_KEY] = config.DD_TRACE_OTEL_SEMANTICS_ENABLED ? 'otel' : 'datadog'

  if (config.OTEL_TRACES_SPAN_METRICS_ENABLED) {
    resourceAttributes['_dd.stats_computed'] = 'true'
  }

  return resourceAttributes
}

/**
 * Creates the OTLP HTTP trace exporter.
 *
 * @param {Config} config - Tracer configuration instance
 * @returns {OtlpHttpTraceExporter} The OTLP HTTP exporter
 */
function createOtlpTraceExporter (config) {
  const exporter = new OtlpHttpTraceExporter(
    config.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
    config.OTEL_EXPORTER_OTLP_TRACES_HEADERS,
    config.OTEL_EXPORTER_OTLP_TRACES_TIMEOUT,
    config.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL,
    buildResourceAttributes(config),
    config.DD_TRACE_OTEL_SEMANTICS_ENABLED
  )

  registerResourceAttributeRefresh(exporter, () => buildResourceAttributes(config))

  return exporter
}

module.exports = {
  OtlpHttpTraceExporter,
  buildResourceAttributes,
  createOtlpTraceExporter,
}
