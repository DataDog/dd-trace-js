'use strict'

const { isIP } = require('node:net')
const os = require('node:os')
const pkg = require('../../../package.json')

const { LogCollapsingLowestDenseDDSketch } = require('../../../vendor/dist/@datadog/sketches-js')
const {
  MEASURED,
  HTTP_STATUS_CODE,
  HTTP_ENDPOINT,
  HTTP_ROUTE,
  HTTP_METHOD,
  SPAN_KIND,
  GRPC_STATUS_CODE,
  BASE_SERVICE,
} = require('../../../ext/tags')
const { fetchAgentInfo } = require('./agent/info')
const { createAgents } = require('./exporters/common/agents')
const { parseUrl } = require('./exporters/common/url')
const { ORIGIN_KEY, TOP_LEVEL_KEY, SVC_SRC_KEY, GRPC_STATUS_NAMES } = require('./constants')
const id = require('./id')
const log = require('./log')
const { quantizePeerIpAddresses } = require('./quantize-peer-ip-addresses')

const GRPC_STATUS_CODE_MAP = Object.fromEntries(GRPC_STATUS_NAMES.map((name, i) => [name, String(i)]))
/** @type {string[]} */
const NO_PEER_TAGS = []
const BASE_SERVICE_PEER_TAG_KEYS = [BASE_SERVICE]
// What the Agent's span concentrator collapses over-limit peer tags to on the tracer side.
const BLOCKED_PEER_TAGS = ['tracer_blocked_value']
const BLOCKED_PEER_TAGS_KEY = BLOCKED_PEER_TAGS.join('\0')
// Distinct peer tag combinations per bucket, the default of libdatadog's span concentrator.
const PEER_TAGS_CARDINALITY_LIMIT = 512
// Peer tag values have a low cardinality, so the quantized form of each raw value is kept, up to this many.
const QUANTIZED_PEER_TAG_VALUES_LIMIT = 1000
/** @type {Map<string, string>} */
const quantizedPeerTagValues = new Map()
/**
 * The `/info` reads get their own connection, so they never hold the one the trace and stats exporters share.
 * Created on the first read, so processes without stats computation allocate none.
 *
 * @type {ReturnType<typeof createAgents> | undefined}
 */
let agentInfoAgents

/**
 * Unreference the sockets of an agent while they are in use too, so an `/info` read never keeps a short-lived
 * process alive. The agent itself only unreferences idle keep-alive sockets.
 *
 * @template {import('node:http').Agent} T
 * @param {T} agent
 * @returns {T}
 */
function unrefSockets (agent) {
  const { createConnection } = agent
  agent.createConnection = function (...args) {
    const socket = /** @type {import('node:net').Socket | undefined} */ (createConnection.apply(this, args))
    socket?.unref?.()
    return socket
  }
  return agent
}

function getAgentInfoAgents () {
  if (agentInfoAgents === undefined) {
    const { httpAgent, httpsAgent } = createAgents(1)
    agentInfoAgents = { httpAgent: unrefSockets(httpAgent), httpsAgent: unrefSockets(httpsAgent) }
  }
  return agentInfoAgents
}

/**
 * @param {string} value
 */
function quantizePeerTagValue (value) {
  let quantized = quantizedPeerTagValues.get(value)
  if (quantized === undefined) {
    if (quantizedPeerTagValues.size >= QUANTIZED_PEER_TAG_VALUES_LIMIT) quantizedPeerTagValues.clear()
    quantized = quantizePeerIpAddresses(value)
    quantizedPeerTagValues.set(value, quantized)
  }
  return quantized
}
const ZERO_ID = id('0')
const { version } = require('./pkg')
const processTags = require('./process-tags')

const { SpanStatsExporter, PEER_TAG_STATS_PATH } = require('./exporters/span-stats')

const {
  DEFAULT_SPAN_NAME,
  DEFAULT_SERVICE_NAME,
  formatServiceName,
} = require('./encode/tags-processors')

const serviceBySpanId = Symbol('span metrics service')
const serviceEntry = Symbol('span metrics service entry')

/** @param {import('./opentracing/span_context')} context */
function readService (context) {
  const service = context.getTag('service.name')
  return typeof service === 'string' && service !== '' ? formatServiceName(service) : DEFAULT_SERVICE_NAME
}

const spanMetricsLifecycle = {
  /** @param {import('./opentracing/span_context')} context */
  start (context) {
    context._spanId[serviceBySpanId] = context
  },

  /** @param {import('./opentracing/span_context')} context */
  finish (context) {
    const { _spanId: spanId, _parentId: parentId } = context
    const service = readService(context)
    if (parentId) {
      // The child holds the same ID object as its parent, even after a partial flush.
      const parent = parentId[serviceBySpanId]
      const parentService = typeof parent === 'string' ? parent : parent && readService(parent)
      if (service !== parentService) {
        spanId[serviceEntry] = true
      }
    }
    spanId[serviceBySpanId] = service
  },
}

class SpanAggStats {
  constructor (aggKey) {
    this.aggKey = aggKey
    this.hits = 0
    this.topLevelHits = 0
    this.topLevelOkDistribution = new LogCollapsingLowestDenseDDSketch()
    this.topLevelErrorDistribution = new LogCollapsingLowestDenseDDSketch()
    this.nonTopLevelOkDistribution = new LogCollapsingLowestDenseDDSketch()
    this.nonTopLevelErrorDistribution = new LogCollapsingLowestDenseDDSketch()
  }

  /**
   * @param {import('./span_format').FormattedSpan} span
   * @param {boolean} isTopLevel
   */
  record (span, isTopLevel) {
    const durationNs = span.duration
    this.hits++
    if (isTopLevel) this.topLevelHits++
    if (span.error) {
      if (isTopLevel) this.topLevelErrorDistribution.accept(durationNs)
      else this.nonTopLevelErrorDistribution.accept(durationNs)
    } else {
      if (isTopLevel) this.topLevelOkDistribution.accept(durationNs)
      else this.nonTopLevelOkDistribution.accept(durationNs)
    }
  }

  toJSON (includePeerTags = true) {
    const {
      name, service, resource, type, statusCode, synthetics, method, endpoint, srvSrc,
      spanKind, rpcStatusCode, peerTags,
    } = this.aggKey
    const base = {
      Name: name,
      Service: service,
      Resource: resource,
      Type: type,
      HTTPStatusCode: statusCode,
      Synthetics: synthetics,
      HTTPMethod: method,
      HTTPEndpoint: endpoint,
      srv_src: srvSrc,
      SpanKind: spanKind,
      GRPCStatusCode: rpcStatusCode,
      PeerTags: includePeerTags ? (peerTags.length > 1 ? peerTags.sort() : peerTags) : NO_PEER_TAGS,
    }
    const rows = []
    if (this.topLevelHits > 0) {
      rows.push({
        ...base,
        Hits: this.topLevelHits,
        TopLevelHits: this.topLevelHits,
        Errors: this.topLevelErrorDistribution.count,
        Duration: this.topLevelOkDistribution.sum + this.topLevelErrorDistribution.sum,
        OkSummary: this.topLevelOkDistribution.toProto(),
        ErrorSummary: this.topLevelErrorDistribution.toProto(),
      })
    }
    const nonTopLevelHits = this.hits - this.topLevelHits
    if (nonTopLevelHits > 0) {
      rows.push({
        ...base,
        Hits: nonTopLevelHits,
        TopLevelHits: 0,
        Errors: this.nonTopLevelErrorDistribution.count,
        Duration: this.nonTopLevelOkDistribution.sum + this.nonTopLevelErrorDistribution.sum,
        OkSummary: this.nonTopLevelOkDistribution.toProto(), // TODO: custom proto encoding
        ErrorSummary: this.nonTopLevelErrorDistribution.toProto(), // TODO: custom proto encoding
      })
    }
    return rows
  }
}

/**
 * Accept canonical decimal strings or numbers in the non-negative int32 range.
 *
 * @param {unknown} value
 */
function toStatusCode (value) {
  if (typeof value === 'number') return value === (value | 0) && value >= 0 ? value : undefined
  if (typeof value !== 'string') return

  const integer = Number(value) | 0
  return integer >= 0 && String(integer) === value ? integer : undefined
}

/**
 * @param {import('./span_format').FormattedSpan} span
 */
function httpStatusCode (span) {
  const datadogStatus = span.meta[HTTP_STATUS_CODE]
  if (datadogStatus) return datadogStatus

  const otelMetaStatus = toStatusCode(span.meta['http.response.status_code'])
  if (otelMetaStatus !== undefined) return otelMetaStatus

  return toStatusCode(span.metrics?.['http.response.status_code']) ?? 0
}

/**
 * The `key:value` peer tags a span is aggregated on, mirroring the Agent's own stats computation: the
 * configured keys for client, producer and consumer spans, and only the base service for internal spans of a
 * service override.
 *
 * @param {import('./span_format').FormattedSpan} span
 * @param {string[]} peerTagKeys Sorted keys the Agent advertises in `peer_tags`.
 * @returns {string[]}
 */
function getPeerTags (span, peerTagKeys) {
  if (peerTagKeys.length === 0) return NO_PEER_TAGS

  const { meta } = span
  const spanKind = meta[SPAN_KIND]?.toLowerCase() ?? ''
  let keys
  if ((spanKind === '' || spanKind === 'internal') && meta[BASE_SERVICE]) {
    keys = BASE_SERVICE_PEER_TAG_KEYS
  } else if (spanKind === 'client' || spanKind === 'producer' || spanKind === 'consumer') {
    keys = peerTagKeys
  } else {
    return NO_PEER_TAGS
  }

  let peerTags
  for (const key of keys) {
    const value = meta[key]
    // A key such as `constructor` resolves to an inherited property of `meta`, not to a tag.
    if (typeof value === 'string' && value !== '') {
      peerTags ??= []
      peerTags.push(`${key}:${quantizePeerTagValue(value)}`)
    }
  }
  return peerTags ?? NO_PEER_TAGS
}

class SpanAggKey {
  /** The peer tags joined on a character tags cannot contain, as they may hold comma-separated host lists. */
  #peerTagsKey

  /**
   * @param {import('./span_format').FormattedSpan} span
   * @param {string[]} [peerTagKeys]
   */
  constructor (span, peerTagKeys = NO_PEER_TAGS) {
    this.name = span.name || DEFAULT_SPAN_NAME
    this.service = span.service || DEFAULT_SERVICE_NAME
    this.resource = span.resource || ''
    this.type = span.type || ''
    this.statusCode = httpStatusCode(span)
    this.synthetics = span.meta[ORIGIN_KEY] === 'synthetics'
    this.endpoint = span.meta[HTTP_ROUTE] || span.meta[HTTP_ENDPOINT] || ''
    this.method = span.meta[HTTP_METHOD] || span.meta['http.request.method'] || ''
    this.srvSrc = span.meta[SVC_SRC_KEY] || ''
    this.spanKind = span.meta[SPAN_KIND] || ''
    // dd gRPC plugin sets a numeric code via setTag; OTel/manual sets a string name via meta.
    // Normalize to numeric string to match the Agent's parseGRPCStatusString convention.
    // Also check OTel semantic aliases (rpc.grpc.status_code, rpc.response.status_code) as
    // the OTel bridge stores attributes under their original key without remapping.
    const grpcCode = span.meta[GRPC_STATUS_CODE] ?? span.metrics?.[GRPC_STATUS_CODE] ??
      span.meta['rpc.grpc.status_code'] ?? span.metrics?.['rpc.grpc.status_code'] ??
      span.meta['rpc.response.status_code'] ?? span.metrics?.['rpc.response.status_code']
    if (typeof grpcCode === 'number') {
      this.rpcStatusCode = String(grpcCode)
    } else if (grpcCode) {
      const upper = String(grpcCode).toUpperCase()
      const numeric = GRPC_STATUS_CODE_MAP[upper]
      if (numeric === undefined) {
        const n = Number(grpcCode)
        this.rpcStatusCode = Number.isInteger(n) && n >= 0 ? String(n) : ''
      } else {
        this.rpcStatusCode = numeric
      }
    } else {
      this.rpcStatusCode = ''
    }
    this.peerTags = getPeerTags(span, peerTagKeys)
    this.#peerTagsKey = this.peerTags.join('\0')
  }

  get peerTagsKey () {
    return this.#peerTagsKey
  }

  blockPeerTags () {
    this.peerTags = BLOCKED_PEER_TAGS
    this.#peerTagsKey = BLOCKED_PEER_TAGS_KEY
  }

  toString () {
    const key = `${this.name},${this.service},${this.resource},${this.type},${this.statusCode},${this.synthetics},` +
      `${this.method},${this.endpoint},${this.srvSrc},${this.spanKind},${this.rpcStatusCode}`
    return this.#peerTagsKey === '' ? key : `${key},${this.#peerTagsKey}`
  }
}

class SpanBuckets extends Map {
  #includeTraceRoot
  #peerTagsCardinalityLimit
  /** @type {Set<string>} */
  #peerTagCombinations = new Set()
  #peerTagsLimitReached = false

  /**
   * @param {boolean} [includeTraceRoot]
   * @param {number} [peerTagsCardinalityLimit] Distinct peer tag combinations kept; 0 keeps all.
   */
  constructor (includeTraceRoot = false, peerTagsCardinalityLimit = 0) {
    super()
    this.#includeTraceRoot = includeTraceRoot
    this.#peerTagsCardinalityLimit = peerTagsCardinalityLimit
  }

  /**
   * @param {import('./span_format').FormattedSpan} span
   * @param {string[]} [peerTagKeys]
   */
  forSpan (span, peerTagKeys) {
    const aggKey = new SpanAggKey(span, peerTagKeys)
    this.#limitPeerTagsCardinality(aggKey)
    const baseKey = aggKey.toString()
    const parentId = span.parent_id
    if (this.#includeTraceRoot && parentId !== undefined && parentId !== null) {
      aggKey.isTraceRoot = parentId.equals(ZERO_ID)
    }
    const key = this.#includeTraceRoot ? `${baseKey},${aggKey.isTraceRoot}` : baseKey

    if (!this.has(key)) {
      this.set(key, new SpanAggStats(aggKey))
    }

    return this.get(key)
  }

  /**
   * Collapse the peer tags of a span onto `tracer_blocked_value` once the bucket holds the maximum number of distinct
   * combinations, like the Agent's span concentrator that dd-trace-go uses. The collapsed entry takes no slot.
   *
   * @param {SpanAggKey} aggKey
   */
  #limitPeerTagsCardinality (aggKey) {
    const combination = aggKey.peerTagsKey
    if (
      this.#peerTagsCardinalityLimit <= 0 ||
      combination === '' ||
      this.#peerTagCombinations.has(combination)
    ) {
      return
    }

    if (this.#peerTagCombinations.size < this.#peerTagsCardinalityLimit) {
      this.#peerTagCombinations.add(combination)
      return
    }

    if (!this.#peerTagsLimitReached) {
      this.#peerTagsLimitReached = true
      log.debug('Stats peer tags cardinality limit (%d) reached for this bucket', this.#peerTagsCardinalityLimit)
    }
    aggKey.blockPeerTags()
  }
}

class TimeBuckets extends Map {
  /** @type {() => SpanBuckets} */
  #createSpanBuckets

  /**
   * @param {boolean} [includeTraceRoot]
   * @param {number} [peerTagsCardinalityLimit] See `SpanBuckets`.
   */
  constructor (includeTraceRoot = false, peerTagsCardinalityLimit = 0) {
    super()
    this.#createSpanBuckets = () => new SpanBuckets(includeTraceRoot, peerTagsCardinalityLimit)
  }

  forTime (time) {
    if (!this.has(time)) {
      this.set(time, this.#createSpanBuckets())
    }

    return this.get(time)
  }
}

class SpanStatsProcessor {
  #config
  #usesAgentHostname = false
  /** @type {string | undefined} */
  #agentAddress
  /** @type {import('node:net').LookupFunction | undefined} */
  #agentLookup
  /** @type {string[]} Peer tag keys from the Agent's `/info`; none until it answered. */
  #peerTagKeys = NO_PEER_TAGS
  #fetchingAgentInfo = false

  /**
   * @param {import('./config/config-base')} config
   * @param {import('./opentelemetry/metrics/otlp_span_stats_exporter').OtlpStatsExporter} [otlpExporter]
   */
  constructor (config, otlpExporter) {
    const {
      stats: {
        DD_TRACE_STATS_COMPUTATION_ENABLED: enabled = false,
        interval = 10,
      } = {},
      hostname,
      port,
      url,
      env,
      tags,
      version: appVersion,
      reportHostname,
      _DD_TRACE_METRICS_OTEL_FLUSH_INTERVAL: flushIntervalMs,
    } = config
    if (!otlpExporter) {
      const exporterConfig = { hostname, port, tags, url }
      if (enabled && url) {
        const { protocol, hostname } = parseUrl(url)
        this.#usesAgentHostname = protocol !== 'unix:' && Boolean(hostname) && !isIP(hostname)
      }
      this.exporter = new SpanStatsExporter(this.#usesAgentHostname
        ? { ...exporterConfig, onResponseAddress: address => this.#setAgentAddress(address) }
        : exporterConfig)
    }
    const intervalMs = otlpExporter ? (flushIntervalMs ?? 10_000) : interval * 1e3
    this.interval = intervalMs / 1e3
    this.bucketSizeNs = intervalMs * 1e6
    this.buckets = new TimeBuckets(Boolean(otlpExporter), PEER_TAGS_CARDINALITY_LIMIT)
    // A non-empty client hostname takes precedence over the agent's own hostname for the resulting
    // metrics, so only send it when explicitly requested.
    this.hostname = reportHostname ? os.hostname() : ''
    this.enabled = enabled
    this.otlpExporter = otlpExporter || null
    if (otlpExporter) {
      this.onSpanFinished = this.#onOtlpSpanFinished
    }
    this.env = env
    this.#config = config
    this.sequence = 0
    this.version = appVersion

    if (this.enabled || this.otlpExporter) {
      this.timer = setInterval(this.onInterval.bind(this), intervalMs)
      this.timer.unref?.()
    }

    this.#refreshPeerTagKeys()
  }

  onInterval () {
    this.#refreshPeerTagKeys()
    this.#flush()
  }

  /**
   * Reuse the address resolved by a stats upload, preserving the Agent URL for HTTP routing and TLS.
   * DNS requests keep Node alive even on an unreferenced socket.
   *
   * @param {string | undefined} address
   */
  #setAgentAddress (address) {
    if (!address || this.#agentAddress === address) return

    this.#agentAddress = address
    const family = isIP(address)
    this.#agentLookup = (hostname, options, callback) => {
      if (options.all) callback(null, [{ address, family }])
      else callback(null, address, family)
    }
    this.#peerTagKeys = NO_PEER_TAGS
    this.#refreshPeerTagKeys()
  }

  /**
   * Read the peer tag keys the Agent aggregates on from its `/info`, which the Agent information client caches. Stats
   * carry peer tags only after the receiver advertises that it can apply tag replacement rules to client stats.
   */
  #refreshPeerTagKeys () {
    const { url } = this.#config
    // Without an Agent URL, as in partial configurations built by benchmarks, there is no `/info` to read.
    if (!this.enabled || this.otlpExporter || this.#fetchingAgentInfo || !url) return
    const lookup = this.#agentLookup
    if (this.#usesAgentHostname && lookup === undefined) return

    this.#fetchingAgentInfo = true
    const agentUrl = /** @type {URL} */ (url)
    const { httpAgent, httpsAgent } = getAgentInfoAgents()
    const agent = agentUrl.protocol === 'https:' ? httpsAgent : httpAgent
    fetchAgentInfo(agentUrl, (error, agentInfo) => {
      this.#fetchingAgentInfo = false
      if (lookup !== this.#agentLookup) {
        this.#refreshPeerTagKeys()
        return
      }
      if (error) {
        log.debug('Could not read the peer tags from the Agent /info: %s', error.message)
        this.#peerTagKeys = NO_PEER_TAGS
        return
      }
      const peerTags = agentInfo?.peer_tags
      const endpoints = agentInfo?.endpoints
      this.#peerTagKeys = Array.isArray(endpoints) && endpoints.includes(PEER_TAG_STATS_PATH) && Array.isArray(peerTags)
        ? peerTags.filter(key => typeof key === 'string' && key !== '' && !key.includes(':')).sort()
        : NO_PEER_TAGS
    }, {
      agent,
      retry: false,
      lookup,
      // A pooled socket could still be connected to the previous address for this URL.
      headers: { connection: 'close' },
    })
  }

  /**
   * Drains pending span statistics and waits for their export.
   * @param {Function} [done]
   */
  forceFlush (done) {
    this.#flush(done)
  }

  #flush (done) {
    const drained = this.#drainBuckets()

    if (this.enabled && !this.otlpExporter) {
      this.exporter.export({
        Hostname: this.hostname,
        Env: this.env,
        Version: this.version || version,
        Stats: this.#toV06Payload(drained),
        Lang: 'javascript',
        TracerVersion: pkg.version,
        RuntimeID: this.#config.tags['runtime-id'],
        Sequence: ++this.sequence,
        ProcessTags: processTags.serialized,
      }, done)
    } else if (this.otlpExporter && drained.length > 0) {
      if (typeof this.otlpExporter.flush === 'function' && done) {
        // Snapshot requests already in flight before starting this boundary
        // export, so a later invocation cannot extend this lifecycle barrier.
        let pending = 2
        const complete = () => {
          if (--pending === 0) done()
        }
        try {
          this.otlpExporter.flush(complete)
        } catch (error) {
          log.error('Failed to flush OTLP span stats:', error)
          complete()
        }
        try {
          this.otlpExporter.export(drained, this.bucketSizeNs, complete)
        } catch (error) {
          log.error('Failed to export OTLP span stats:', error)
          complete()
        }
      } else {
        this.otlpExporter.export(drained, this.bucketSizeNs, done)
      }
    } else if (this.otlpExporter) {
      if (typeof this.otlpExporter.flush === 'function') this.otlpExporter.flush(done)
      else done?.()
    } else done?.()
  }

  /** @param {import('./span_format').FormattedSpan} span */
  onSpanFinished (span) {
    if (this.enabled) {
      this.#recordSpan(span, Boolean(span.metrics[TOP_LEVEL_KEY]))
    }
  }

  /** @param {import('./span_format').FormattedSpan} span */
  #onOtlpSpanFinished (span) {
    this.#recordSpan(span, Boolean(span.metrics[TOP_LEVEL_KEY] || span.span_id[serviceEntry]))
  }

  /**
   * @param {import('./span_format').FormattedSpan} span
   * @param {boolean} isTopLevel
   */
  #recordSpan (span, isTopLevel) {
    if (!isTopLevel && !span.metrics[MEASURED]) {
      return
    }

    const spanEndNs = span.start + span.duration
    const bucketTime = spanEndNs - (spanEndNs % this.bucketSizeNs)

    this.buckets.forTime(bucketTime)
      .forSpan(span, this.#peerTagKeys)
      .record(span, isTopLevel)
  }

  #drainBuckets () {
    const drained = []
    for (const [timeNs, bucket] of this.buckets.entries()) {
      drained.push({ timeNs, bucket })
    }
    this.buckets.clear()
    return drained
  }

  #toV06Payload (drained) {
    const { bucketSizeNs } = this
    const includePeerTags = this.#peerTagKeys.length > 0
    return drained.map(({ timeNs, bucket }) => ({
      Start: timeNs,
      Duration: bucketSizeNs,
      Stats: [...bucket.values()].flatMap(stats => stats.toJSON(includePeerTags)),
    }))
  }
}

module.exports = {
  SpanAggStats,
  SpanAggKey,
  SpanBuckets,
  TimeBuckets,
  SpanStatsProcessor,
  spanMetricsLifecycle,
}
