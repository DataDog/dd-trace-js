'use strict'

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
const { ORIGIN_KEY, TOP_LEVEL_KEY, SVC_SRC_KEY, GRPC_STATUS_NAMES } = require('./constants')
const id = require('./id')
const log = require('./log')
const { quantizePeerIpAddresses } = require('./quantize-peer-ip-addresses')

const GRPC_STATUS_CODE_MAP = Object.fromEntries(GRPC_STATUS_NAMES.map((name, i) => [name, String(i)]))
/** @type {string[]} */
const NO_PEER_TAGS = []
// What the Agent's span concentrator collapses over-limit peer tags to on the tracer side.
const BLOCKED_PEER_TAGS = ['tracer_blocked_value']
const BLOCKED_PEER_TAGS_KEY = BLOCKED_PEER_TAGS.join('\0')
// Distinct peer tag combinations per bucket, the default of libdatadog's span concentrator.
const PEER_TAGS_CARDINALITY_LIMIT = 512
// Peer tag values have a low cardinality, so the quantized form of each raw value is kept, up to this many.
const QUANTIZED_PEER_TAG_VALUES_LIMIT = 1000
/** @type {Map<string, string>} */
const quantizedPeerTagValues = new Map()
/** @type {Uint8Array | undefined} */
let emptySketchProto
const FROM_FIELDS = Symbol('fromFields')

function getEmptySketchProto () {
  if (emptySketchProto === undefined) {
    emptySketchProto = new LogCollapsingLowestDenseDDSketch().toProto()
  }
  return emptySketchProto
}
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
  const { createConnection, reuseSocket } = agent
  agent.createConnection = function (...args) {
    const socket = /** @type {import('node:net').Socket | undefined} */ (createConnection.apply(this, args))
    socket?.unref?.()
    return socket
  }
  agent.reuseSocket = function (socket, request) {
    reuseSocket.call(this, socket, request)
    const reused = /** @type {import('node:net').Socket} */ (socket)
    reused.unref?.()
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

const { SpanStatsExporter } = require('./exporters/span-stats')

const {
  DEFAULT_SPAN_NAME,
  DEFAULT_SERVICE_NAME,
} = require('./encode/tags-processors')

class SpanAggStats {
  constructor (aggKey) {
    this.aggKey = aggKey
    this.hits = 0
    this.topLevelHits = 0
    /** @type {LogCollapsingLowestDenseDDSketch | undefined} */
    this.topLevelOkDistribution = undefined
    /** @type {LogCollapsingLowestDenseDDSketch | undefined} */
    this.topLevelErrorDistribution = undefined
    /** @type {LogCollapsingLowestDenseDDSketch | undefined} */
    this.nonTopLevelOkDistribution = undefined
    /** @type {LogCollapsingLowestDenseDDSketch | undefined} */
    this.nonTopLevelErrorDistribution = undefined
  }

  record (span) {
    const durationNs = span.duration
    this.hits++
    if (span.metrics[TOP_LEVEL_KEY]) {
      this.topLevelHits++
      if (span.error) {
        this.topLevelErrorDistribution ??= new LogCollapsingLowestDenseDDSketch()
        this.topLevelErrorDistribution.accept(durationNs)
      } else {
        this.topLevelOkDistribution ??= new LogCollapsingLowestDenseDDSketch()
        this.topLevelOkDistribution.accept(durationNs)
      }
    } else if (span.error) {
      this.nonTopLevelErrorDistribution ??= new LogCollapsingLowestDenseDDSketch()
      this.nonTopLevelErrorDistribution.accept(durationNs)
    } else {
      this.nonTopLevelOkDistribution ??= new LogCollapsingLowestDenseDDSketch()
      this.nonTopLevelOkDistribution.accept(durationNs)
    }
  }

  toJSON () {
    if (this.hits === 0) return []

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
      PeerTags: peerTags,
    }
    const rows = []
    if (this.topLevelHits > 0) {
      const ok = this.topLevelOkDistribution
      const err = this.topLevelErrorDistribution
      rows.push({
        ...base,
        Hits: this.topLevelHits,
        TopLevelHits: this.topLevelHits,
        Errors: err ? err.count : 0,
        Duration: (ok ? ok.sum : 0) + (err ? err.sum : 0),
        OkSummary: ok ? ok.toProto() : getEmptySketchProto(),
        ErrorSummary: err ? err.toProto() : getEmptySketchProto(),
      })
    }
    const nonTopLevelHits = this.hits - this.topLevelHits
    if (nonTopLevelHits > 0) {
      const ok = this.nonTopLevelOkDistribution
      const err = this.nonTopLevelErrorDistribution
      rows.push({
        ...base,
        Hits: nonTopLevelHits,
        TopLevelHits: 0,
        Errors: err ? err.count : 0,
        Duration: (ok ? ok.sum : 0) + (err ? err.sum : 0),
        OkSummary: ok ? ok.toProto() : getEmptySketchProto(),
        ErrorSummary: err ? err.toProto() : getEmptySketchProto(),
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
 * @param {Record<string, unknown>} meta
 * @param {Record<string, unknown> | undefined} metrics
 */
function httpStatusCode (meta, metrics) {
  const datadogStatus = meta[HTTP_STATUS_CODE]
  if (datadogStatus) return datadogStatus

  const otelMetaStatus = toStatusCode(meta['http.response.status_code'])
  if (otelMetaStatus !== undefined) return otelMetaStatus

  return toStatusCode(metrics?.['http.response.status_code']) ?? 0
}

/**
 * Normalize gRPC status code to a numeric string to match the Agent's parseGRPCStatusString convention.
 * Also checks OTel semantic aliases (rpc.grpc.status_code, rpc.response.status_code) as the OTel bridge
 * stores attributes under their original key without remapping.
 *
 * @param {Record<string, unknown>} meta
 * @param {Record<string, unknown> | undefined} metrics
 */
function grpcStatusCode (meta, metrics) {
  const grpcCode = meta[GRPC_STATUS_CODE] ?? metrics?.[GRPC_STATUS_CODE] ??
    meta['rpc.grpc.status_code'] ?? metrics?.['rpc.grpc.status_code'] ??
    meta['rpc.response.status_code'] ?? metrics?.['rpc.response.status_code']
  if (grpcCode === undefined) return ''
  if (typeof grpcCode === 'number') return String(grpcCode)
  if (!grpcCode) return ''

  const upper = String(grpcCode).toUpperCase()
  const numeric = GRPC_STATUS_CODE_MAP[upper]
  if (numeric !== undefined) return numeric

  const n = Number(grpcCode)
  return Number.isInteger(n) && n >= 0 ? String(n) : ''
}

/**
 * Collect the sorted `key:value` peer tags a span is aggregated on, mirroring the Agent's own stats computation:
 * the configured keys for client, producer and consumer spans, and only the base service for internal spans of a
 * service override.
 *
 * Returns `''` when no peer tags apply, a single `'key:value'` string when one applies, or a sorted `string[]`
 * when two or more apply, avoiding array allocations on the common 0- and 1-tag paths.
 *
 * @param {Record<string, unknown>} meta
 * @param {string} rawSpanKind
 * @param {string[]} peerTagKeys Keys the Agent advertises in `peer_tags`.
 * @returns {string | string[]}
 */
function collectPeerTags (meta, rawSpanKind, peerTagKeys) {
  if (peerTagKeys.length === 0) return ''

  let spanKind = rawSpanKind
  if (
    spanKind !== '' &&
    spanKind !== 'server' &&
    spanKind !== 'client' &&
    spanKind !== 'internal' &&
    spanKind !== 'producer' &&
    spanKind !== 'consumer'
  ) {
    spanKind = spanKind.toLowerCase()
  }

  if (spanKind === '' || spanKind === 'internal') {
    const baseService = meta[BASE_SERVICE]
    if (typeof baseService === 'string' && baseService !== '') {
      return `${BASE_SERVICE}:${quantizePeerTagValue(baseService)}`
    }
    return ''
  }

  if (spanKind !== 'client' && spanKind !== 'producer' && spanKind !== 'consumer') {
    return ''
  }

  let firstTag = ''
  /** @type {string[] | undefined} */
  let peerTags
  for (let i = 0; i < peerTagKeys.length; i++) {
    const key = peerTagKeys[i]
    const value = meta[key]
    // A key such as `constructor` resolves to an inherited property of `meta`, not to a tag.
    if (typeof value === 'string' && value !== '') {
      const tag = `${key}:${quantizePeerTagValue(value)}`
      if (firstTag === '') {
        firstTag = tag
      } else if (peerTags === undefined) {
        peerTags = firstTag > tag ? [tag, firstTag] : [firstTag, tag]
      } else {
        peerTags.push(tag)
      }
    }
  }

  if (peerTags === undefined) return firstTag
  if (peerTags.length > 2) peerTags.sort()
  return peerTags
}

let createSpanAggKey

class SpanAggKey {
  /** The peer tags joined on a character tags cannot contain, as they may hold comma-separated host lists. */
  #peerTagsKey

  static {
    createSpanAggKey = (
      name, service, resource, type, statusCode, synthetics,
      endpoint, method, srvSrc, spanKind, rpcStatusCode,
      peerTags, peerTagsKey, isTraceRoot
    ) => {
      const aggKey = new SpanAggKey(FROM_FIELDS)
      aggKey.name = name
      aggKey.service = service
      aggKey.resource = resource
      aggKey.type = type
      aggKey.statusCode = statusCode
      aggKey.synthetics = synthetics
      aggKey.endpoint = endpoint
      aggKey.method = method
      aggKey.srvSrc = srvSrc
      aggKey.spanKind = spanKind
      aggKey.rpcStatusCode = rpcStatusCode
      aggKey.peerTags = peerTags
      aggKey.#peerTagsKey = peerTagsKey
      if (isTraceRoot !== undefined) aggKey.isTraceRoot = isTraceRoot
      return aggKey
    }
  }

  /**
   * @param {import('./span_format').FormattedSpan} span
   * @param {string[]} [peerTagKeys]
   */
  constructor (span, peerTagKeys = NO_PEER_TAGS) {
    if (span === FROM_FIELDS) return

    const { meta, metrics } = span
    this.name = span.name || DEFAULT_SPAN_NAME
    this.service = span.service || DEFAULT_SERVICE_NAME
    this.resource = span.resource || ''
    this.type = span.type || ''
    this.statusCode = httpStatusCode(meta, metrics)
    this.synthetics = meta[ORIGIN_KEY] === 'synthetics'
    this.endpoint = meta[HTTP_ROUTE] || meta[HTTP_ENDPOINT] || ''
    this.method = meta[HTTP_METHOD] || meta['http.request.method'] || ''
    this.srvSrc = meta[SVC_SRC_KEY] || ''
    this.spanKind = meta[SPAN_KIND] || ''
    this.rpcStatusCode = grpcStatusCode(meta, metrics)
    const rawPeerTags = collectPeerTags(meta, this.spanKind, peerTagKeys)
    if (rawPeerTags === '') {
      this.peerTags = NO_PEER_TAGS
      this.#peerTagsKey = ''
    } else if (typeof rawPeerTags === 'string') {
      this.peerTags = [rawPeerTags]
      this.#peerTagsKey = rawPeerTags
    } else {
      this.peerTags = rawPeerTags
      this.#peerTagsKey = rawPeerTags.length === 2 ? `${rawPeerTags[0]}\0${rawPeerTags[1]}` : rawPeerTags.join('\0')
    }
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
  forSpan (span, peerTagKeys = NO_PEER_TAGS) {
    const { meta, metrics } = span
    const name = span.name || DEFAULT_SPAN_NAME
    const service = span.service || DEFAULT_SERVICE_NAME
    const resource = span.resource || ''
    const type = span.type || ''
    const statusCode = httpStatusCode(meta, metrics)
    const synthetics = meta[ORIGIN_KEY] === 'synthetics'
    const endpoint = meta[HTTP_ROUTE] || meta[HTTP_ENDPOINT] || ''
    const method = meta[HTTP_METHOD] || meta['http.request.method'] || ''
    const srvSrc = meta[SVC_SRC_KEY] || ''
    const spanKind = meta[SPAN_KIND] || ''
    const rpcStatusCode = grpcStatusCode(meta, metrics)

    const rawPeerTags = collectPeerTags(meta, spanKind, peerTagKeys)
    const peerTagsKey = typeof rawPeerTags === 'string'
      ? rawPeerTags
      : (rawPeerTags.length === 2 ? `${rawPeerTags[0]}\0${rawPeerTags[1]}` : rawPeerTags.join('\0'))

    let isTraceRoot
    if (this.#includeTraceRoot) {
      const parentId = span.parent_id
      if (parentId !== undefined && parentId !== null) {
        isTraceRoot = parentId.equals(ZERO_ID)
      }
    }

    const baseKey = `${name},${service},${resource},${type},${statusCode},${synthetics},` +
      `${method},${endpoint},${srvSrc},${spanKind},${rpcStatusCode}`
    let key = baseKey
    if (peerTagsKey !== '') {
      key += `,${peerTagsKey}`
    }
    if (this.#includeTraceRoot) {
      key += `,${isTraceRoot}`
    }

    let stats = this.get(key)
    if (stats === undefined) {
      let resolvedPeerTagsKey = peerTagsKey
      let peerTags
      if (peerTagsKey !== '' && this.#isPeerTagsBlocked(peerTagsKey)) {
        resolvedPeerTagsKey = BLOCKED_PEER_TAGS_KEY
        key = this.#includeTraceRoot
          ? `${baseKey},${BLOCKED_PEER_TAGS_KEY},${isTraceRoot}`
          : `${baseKey},${BLOCKED_PEER_TAGS_KEY}`
        stats = this.get(key)
        if (stats !== undefined) return stats
        peerTags = BLOCKED_PEER_TAGS
      } else if (rawPeerTags === '') {
        peerTags = NO_PEER_TAGS
      } else if (typeof rawPeerTags === 'string') {
        peerTags = [rawPeerTags]
      } else {
        peerTags = rawPeerTags
      }
      const aggKey = createSpanAggKey(
        name, service, resource, type, statusCode, synthetics,
        endpoint, method, srvSrc, spanKind, rpcStatusCode,
        peerTags, resolvedPeerTagsKey, isTraceRoot
      )
      stats = new SpanAggStats(aggKey)
      this.set(key, stats)
    }

    return stats
  }

  /**
   * Collapse the peer tags of a span onto `tracer_blocked_value` once the bucket holds the maximum number of distinct
   * combinations, like the Agent's span concentrator that dd-trace-go uses. The collapsed entry takes no slot.
   *
   * @param {string} combination
   */
  #isPeerTagsBlocked (combination) {
    if (this.#peerTagsCardinalityLimit <= 0 || this.#peerTagCombinations.has(combination)) {
      return false
    }

    if (this.#peerTagCombinations.size < this.#peerTagsCardinalityLimit) {
      this.#peerTagCombinations.add(combination)
      return false
    }

    if (!this.#peerTagsLimitReached) {
      this.#peerTagsLimitReached = true
      log.debug('Stats peer tags cardinality limit (%d) reached for this bucket', this.#peerTagsCardinalityLimit)
    }
    return true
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
    let bucket = this.get(time)
    if (bucket === undefined) {
      bucket = this.#createSpanBuckets()
      this.set(time, bucket)
    }

    return bucket
  }
}

class SpanStatsProcessor {
  #config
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
      this.exporter = new SpanStatsExporter({ hostname, port, tags, url })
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
   * Read the peer tag keys the Agent aggregates on from its `/info`, which the Agent information client caches. Stats
   * computed before the first answer carry no peer tags; while the Agent does not answer, the last answer applies.
   */
  #refreshPeerTagKeys () {
    const { url } = this.#config
    // Without an Agent URL, as in partial configurations built by benchmarks, there is no `/info` to read.
    if (!this.enabled || this.otlpExporter || this.#fetchingAgentInfo || !url) return

    this.#fetchingAgentInfo = true
    const agentUrl = /** @type {URL} */ (url)
    const { httpAgent, httpsAgent } = getAgentInfoAgents()
    const agent = agentUrl.protocol === 'https:' ? httpsAgent : httpAgent
    fetchAgentInfo(agentUrl, (error, agentInfo) => {
      this.#fetchingAgentInfo = false
      if (error) {
        log.debug('Could not read the peer tags from the Agent /info: %s', error.message)
        return
      }
      const peerTags = agentInfo?.peer_tags
      this.#peerTagKeys = Array.isArray(peerTags) ? peerTags.filter(key => typeof key === 'string') : NO_PEER_TAGS
    }, { agent, retry: false })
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

  onSpanFinished (span) {
    if (!this.enabled && !this.otlpExporter) return
    if (!span.metrics[TOP_LEVEL_KEY] && !span.metrics[MEASURED]) return

    const spanEndNs = span.start + span.duration
    const bucketTime = spanEndNs - (spanEndNs % this.bucketSizeNs)

    this.buckets.forTime(bucketTime)
      .forSpan(span, this.#peerTagKeys)
      .record(span)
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
    return drained.map(({ timeNs, bucket }) => ({
      Start: timeNs,
      Duration: bucketSizeNs,
      Stats: [...bucket.values()].flatMap(stats => stats.toJSON()),
    }))
  }
}

module.exports = {
  SpanAggStats,
  SpanAggKey,
  SpanBuckets,
  TimeBuckets,
  SpanStatsProcessor,
}
