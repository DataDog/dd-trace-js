'use strict'

const assert = require('node:assert/strict')

const { channel } = require('dc-polyfill')

const { getAllBaggageItems } = require('../../../packages/dd-trace/src/baggage')
const id = require('../../../packages/dd-trace/src/id')
const {
  PROPAGATED_ML_APP_KEY,
  PROPAGATED_PARENT_AGENT_ID_KEY,
  PROPAGATED_PARENT_AGENT_NAME_KEY,
  PROPAGATED_PARENT_ID_KEY,
} = require('../../../packages/dd-trace/src/llmobs/constants/tags')
const SpanContext = require('../../../packages/dd-trace/src/opentracing/span_context')
const TextMapPropagator = require('../../../packages/dd-trace/src/opentracing/propagation/text_map')
const TraceState = require('../../../packages/dd-trace/src/opentracing/propagation/tracestate')
const guard = require('../startup-guard')

const { VARIANT } = process.env

const OPERATIONS = Number(process.env.OPERATIONS)
const WITH_TRACE_TAG_REPLACEMENTS = VARIANT === 'inject-replacements'

/**
 * @typedef {object} TraceTagInjection
 * @property {Array<string | undefined>} [traceTagReplacements]
 * @property {number} [optionalTraceTagCount]
 */

const styles = ['datadog', 'tracecontext', 'baggage']
const baggage = {
  DD_TRACE_BAGGAGE_MAX_BYTES: 8192,
  DD_TRACE_BAGGAGE_MAX_ITEMS: 64,
  DD_TRACE_BAGGAGE_TAG_KEYS: ['user.id', 'session.id', 'account.id'],
  DD_TRACE_LEGACY_BAGGAGE_ENABLED: true,
}

// Benchmark CI runs this fixture on both revisions without loading the full Config.
const config = {
  propagation: {
    DD_TRACE_PROPAGATION_STYLE_EXTRACT: styles,
    DD_TRACE_PROPAGATION_STYLE_INJECT: styles,
  },
  tracing: { DD_APM_TRACING_ENABLED: true },
  baggage,
  tracePropagationStyle: { extract: styles, inject: styles },
  baggageMaxBytes: baggage.DD_TRACE_BAGGAGE_MAX_BYTES,
  baggageMaxItems: baggage.DD_TRACE_BAGGAGE_MAX_ITEMS,
  baggageTagKeys: baggage.DD_TRACE_BAGGAGE_TAG_KEYS,
  legacyBaggageEnabled: baggage.DD_TRACE_LEGACY_BAGGAGE_ENABLED,
  DD_TRACE_X_DATADOG_TAGS_MAX_LENGTH: 512,
  DD_TRACE_PROPAGATION_EXTRACT_FIRST: false,
  DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT: 'continue',
}
const propagator = new TextMapPropagator(config)

// Realistic incoming carrier: traceparent + 4-vendor tracestate + 4-key baggage. Most
// production baggage is plain ASCII (tenant / user / session / locale); the percent
// variant lives below for the slow-path no-regression check.
const EXTRACT_CARRIER_ASCII = {
  traceparent: '00-1234567890abcdef1234567890abcdef-1234567890abcdef-01',
  tracestate: 'dd=s:2;p:abc,vendor1=k1:v1,vendor2=k1:v1;k2:v2,foo=bar',
  baggage: 'tenant=acme,user=ada,session=abcdef0123456789,locale=en-US',
}

const EXTRACT_CARRIER_PERCENT = {
  ...EXTRACT_CARRIER_ASCII,
  baggage: 'tenant=acme%20corp,path=%2Forders%2Fnew,note=hello%20world',
}

const EXTRACT_CARRIER_DATADOG = {
  'x-datadog-trace-id': '1234567890',
  'x-datadog-parent-id': '9876543210',
  'x-datadog-sampling-priority': '1',
  'x-datadog-origin': 'synthetics',
  'x-datadog-tags': '_dd.p.dm=-1,_dd.p.tid=1234567890abcdef',
}

const TRACE_TAG_REPLACEMENTS = [
  PROPAGATED_PARENT_ID_KEY, 'abcdef1234567890',
  PROPAGATED_ML_APP_KEY, 'benchmark-app',
  PROPAGATED_PARENT_AGENT_ID_KEY, '0123456789abcdef',
  PROPAGATED_PARENT_AGENT_NAME_KEY, 'benchmark-agent',
]

const injectContext = new SpanContext({
  traceId: id('1234567890abcdef'),
  spanId: id('abcdef1234567890'),
  sampling: { priority: 1 },
  baggageItems: { tenant: 'acme', user: 'ada', session: 'abcdef0123456789' },
  trace: {
    tags: { '_dd.p.dm': '-1', '_dd.p.tid': '1234567890abcdef' },
    started: [],
    finished: [],
  },
  tracestate: WITH_TRACE_TAG_REPLACEMENTS ? TraceState.fromString(EXTRACT_CARRIER_ASCII.tracestate) : undefined,
})

const injectCh = channel('dd-trace:span:inject')

/** @param {TraceTagInjection} injection */
function addTraceTagReplacements (injection) {
  injection.traceTagReplacements = TRACE_TAG_REPLACEMENTS
  injection.optionalTraceTagCount = 2
}

if (WITH_TRACE_TAG_REPLACEMENTS) injectCh.subscribe(addTraceTagReplacements)

// Pre-flight: confirm the selected variant does real work; catches a silent
// breakage where the duck-typed config is missing a field the propagator now reads.
if (VARIANT === 'extract') {
  const sanityExtract = propagator.extract(EXTRACT_CARRIER_ASCII)
  assert.ok(sanityExtract?._traceId, 'extract returned no trace id')
} else if (VARIANT === 'extract-baggage-percent') {
  const sanityExtract = propagator.extract(EXTRACT_CARRIER_PERCENT)
  assert.ok(sanityExtract?._traceId, 'extract returned no trace id')
  assert.strictEqual(getAllBaggageItems().tenant, 'acme corp')
} else if (VARIANT === 'extract-datadog') {
  const sanityExtract = propagator.extract(EXTRACT_CARRIER_DATADOG)
  assert.strictEqual(sanityExtract?.toTraceId(), '1234567890')
  assert.strictEqual(sanityExtract?._sampling.priority, 1)
  assert.strictEqual(sanityExtract?._trace.origin, 'synthetics')
  assert.deepStrictEqual(sanityExtract?._trace.tags, {
    '_dd.p.dm': '-1',
    '_dd.p.tid': '1234567890abcdef',
  })
} else if (VARIANT === 'inject' || WITH_TRACE_TAG_REPLACEMENTS) {
  const sanityInjected = {}
  propagator.inject(injectContext, sanityInjected)
  if (WITH_TRACE_TAG_REPLACEMENTS) {
    assert.strictEqual(
      sanityInjected['x-datadog-tags'],
      '_dd.p.dm=-1,_dd.p.tid=1234567890abcdef,' +
      '_dd.p.llmobs_parent_id=abcdef1234567890,_dd.p.llmobs_ml_app=benchmark-app,' +
      '_dd.p.llmobs_pagent_span_id=0123456789abcdef,_dd.p.llmobs_pagent_name=benchmark-agent'
    )
    assert.strictEqual(
      sanityInjected.tracestate,
      'dd=t.llmobs_pagent_name:benchmark-agent;t.llmobs_pagent_span_id:0123456789abcdef;' +
      't.llmobs_ml_app:benchmark-app;t.llmobs_parent_id:abcdef1234567890;' +
      't.tid:1234567890abcdef;t.dm:-1;s:1;p:abc,' +
      'vendor1=k1:v1,vendor2=k1:v1;k2:v2,foo=bar'
    )
  } else {
    assert.ok(sanityInjected.traceparent && sanityInjected['x-datadog-trace-id'], 'inject populated no headers')
  }
}

guard.loopStart()
if (VARIANT === 'extract') {
  for (let iteration = 0; iteration < OPERATIONS; iteration++) {
    propagator.extract(EXTRACT_CARRIER_ASCII)
  }
} else if (VARIANT === 'extract-baggage-percent') {
  for (let iteration = 0; iteration < OPERATIONS; iteration++) {
    propagator.extract(EXTRACT_CARRIER_PERCENT)
  }
} else if (VARIANT === 'extract-datadog') {
  for (let iteration = 0; iteration < OPERATIONS; iteration++) {
    propagator.extract(EXTRACT_CARRIER_DATADOG)
  }
} else if (VARIANT === 'inject' || WITH_TRACE_TAG_REPLACEMENTS) {
  for (let iteration = 0; iteration < OPERATIONS; iteration++) {
    propagator.inject(injectContext, {})
  }
}
guard.done()
if (WITH_TRACE_TAG_REPLACEMENTS) injectCh.unsubscribe(addTraceTagReplacements)
