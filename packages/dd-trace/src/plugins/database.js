'use strict'

const { performance } = require('node:perf_hooks')
const { toUSVString } = require('node:util')

const { LRUCache } = require('../../../../vendor/dist/lru-cache')
const { storage } = require('../../../datadog-core')
const { PEER_SERVICE_KEY, PEER_SERVICE_SOURCE_KEY } = require('../constants')
const propagationHash = require('../propagation-hash')
const { truncateString } = require('../util')
const StoragePlugin = require('./storage')

const legacyStorage = storage('legacy')

/**
 * @typedef {import('./tracing').FinishContext & {
 *   startTime?: number,
 *   parentStore?: ReturnType<typeof legacyStorage.getStore>,
 *   currentStore?: { span?: import('../opentracing/span') },
 *   error?: unknown
 * }} PoolAcquireContext
 */

// Unreserved RFC 3986 set that `encodeURIComponent` leaves untouched (a conservative subset:
// `! * ' ( )` are also untouched but rarely appear in db / host / service names so we skip them).
const SAFE_ENCODE_RE = /^[\w\-.~]*$/

// Cap `#dbmPrefixCache` so a high-cardinality `db.name` (MongoDB sets it to
// `${database}.${collection}`) cannot grow the map without bound. Steady-state working sets
// fit well below the cap; cache misses cost a few hundred nanoseconds, so an evicted entry
// rebuilds cheaply on the next query.
const DBM_PREFIX_CACHE_MAX = 256

class DatabasePlugin extends StoragePlugin {
  static operation = 'query'
  static peerServicePrecursors = ['db.name']
  /** @type {boolean | undefined} */
  static poolAcquireDefault = undefined

  // dde / ddps / ddpv are tracer-process constants. They are baked in at `configure()` time as
  // two pre-templated fragments — `dbmEnvFragment` splices between dddbs and ddh; `dbmEndFragment`
  // trails ddh — so per-query work shrinks to encoding dddb / dddbs / ddh and concatenating.
  #dbmEnvFragment
  #dbmEndFragment
  // Cache the rendered prefix per `${db.name}\0${out.host}\0${serviceName}`. The triple is
  // connection-stable for a real workload, so the steady state is one `LRUCache.get` plus the
  // optional per-call `,ddprs='...'` suffix.
  #dbmPrefixCache = new LRUCache({ max: DBM_PREFIX_CACHE_MAX })

  /**
   * @override
   * @param {boolean | import('../config/config-base') & {enabled: boolean, poolAcquire?: boolean}} config
   */
  configure (config) {
    const { poolAcquireDefault } = /** @type {typeof DatabasePlugin} */ (this.constructor)
    if (typeof config !== 'boolean' && poolAcquireDefault !== undefined) {
      config = {
        ...config,
        poolAcquire: config.poolAcquire ?? this._tracerConfig.DD_TRACE_DB_POOL_ACQUIRE_ENABLED ?? poolAcquireDefault,
      }
    }

    super.configure(config)
    this.#dbmEnvFragment = `,dde='${encode(this.tracer._env)}',`
    this.#dbmEndFragment = `,ddps='${encode(this.tracer._service)}',ddpv='${encode(String(this.tracer._version))}'`
    this.#dbmPrefixCache.clear()
  }

  /**
   * @template {PoolAcquireContext} Context
   * @param {(ctx: Context) => void} start
   * @param {(ctx: Context & { poolWaitTime: number }) => void} finish
   */
  addPoolAcquireSubscriptions (start, finish) {
    const startChannel = `apm:${this.component}:pool:acquire:start`
    const finishChannel = `apm:${this.component}:pool:acquire:finish`
    const minimum = this._tracerConfig.DD_TRACE_DB_POOL_ACQUIRE_MIN_WAIT_MS

    if (minimum === 0) {
      this.addSub(startChannel, start, 'poolAcquire')
      this.addSub(finishChannel, finish)
      return
    }

    this.addSub(startChannel, /** @param {Context} ctx */ ctx => {
      ctx.parentStore = legacyStorage.getStore()
    }, 'poolAcquire')

    // A disabled start subscription can still have an admitted checkout to finish.
    this.addSub(finishChannel, /** @param {Context & { poolWaitTime: number }} ctx */ ctx => {
      if (!(ctx.poolWaitTime >= minimum) || !Object.hasOwn(ctx, 'parentStore')) return

      if (ctx.startTime === undefined) {
        ctx.finishTime = performance.timeOrigin + performance.now()
        ctx.startTime = ctx.finishTime - ctx.poolWaitTime
      } else {
        ctx.finishTime = ctx.startTime + ctx.poolWaitTime
      }
      const parentStore = /** @type {NonNullable<PoolAcquireContext['parentStore']>} */ (ctx.parentStore)
      legacyStorage.run(parentStore, start, ctx)
      finish(ctx)
    })
  }

  /**
   * @param {string} serviceName
   * @param {import('../../../..').Span} span
   * @param {object} peerData
   */
  #createDBMPropagationCommentService (serviceName, span, peerData) {
    const spanTags = span.context().getTags()
    const dddb = spanTags['db.name']
    const ddh = spanTags['out.host']
    const cacheKey = `${dddb ?? ''}\0${ddh ?? ''}\0${serviceName ?? ''}`

    let prefix = this.#dbmPrefixCache.get(cacheKey)
    if (prefix === undefined) {
      prefix = `dddb='${encode(dddb)}',dddbs='${encode(serviceName)}'${this.#dbmEnvFragment}` +
        `ddh='${encode(ddh)}'${this.#dbmEndFragment}`
      this.#dbmPrefixCache.set(cacheKey, prefix)
    }

    // `dddbs` never follows the peer service: it is always the configured database service, and the
    // peer service is reported through `ddprs` only, and only when it was set explicitly.
    const peerService = peerData?.[PEER_SERVICE_KEY]
    if (peerService && peerData[PEER_SERVICE_SOURCE_KEY] === PEER_SERVICE_KEY) {
      return `${prefix},ddprs='${encode(peerService)}'`
    }
    return prefix
  }

  /**
   * @param {import('../../../..').Span} span
   * @param {string} serviceName
   * @param {boolean} disableFullMode
   */
  createDbmComment (span, serviceName, disableFullMode = false) {
    const mode = this.config.dbmPropagationMode

    if (mode === 'disabled') {
      return null
    }

    const peerData = this.getPeerService(span.context().getTags())
    const servicePropagation = this.#createDBMPropagationCommentService(serviceName, span, peerData)

    let dbmComment = servicePropagation

    // Add propagation hash if process tags are enabled and either SQL base hash injection is enabled
    // or dynamic_service mode implicitly enables it
    if (propagationHash.isEnabled() && (this.config['dbm.injectSqlBaseHash'] || mode === 'dynamic_service')) {
      const hashBase64 = propagationHash.getHashBase64()
      if (hashBase64) {
        dbmComment += `,ddsh='${hashBase64}'`
        // Add hash to span meta as a tag
        span.setTag('_dd.propagated_hash', hashBase64)
      }
    }

    if (disableFullMode || mode === 'service' || mode === 'dynamic_service') {
      return dbmComment
    } else if (mode === 'full') {
      span.setTag('_dd.dbm_trace_injected', 'true')
      span._processor.sample(span)
      const traceparent = span._spanContext.toTraceparent()
      return `${dbmComment},traceparent='${traceparent}'`
    }
  }

  /**
   * @param {import('../../../..').Span} span
   * @param {string} query
   * @param {string} serviceName
   * @param {boolean} disableFullMode
   */
  injectDbmQuery (span, query, serviceName, disableFullMode = false) {
    const dbmTraceComment = this.createDbmComment(span, serviceName, disableFullMode)

    if (!dbmTraceComment) {
      return query
    }

    return this.config.appendComment
      ? `${query} /*${dbmTraceComment}*/`
      : `/*${dbmTraceComment}*/ ${query}`
  }

  /**
   * @param {string} query
   */
  maybeTruncate (query) {
    const maxLength = typeof this.config.truncate === 'number'
      ? this.config.truncate
      : 5000 // same as what the agent does

    if (this.config.truncate && query && query.length > maxLength) {
      query = truncateString(query, maxLength, '...')
    }

    return query
  }
}

/**
 * @param {string | number | undefined | null} value
 */
function encode (value) {
  if (!value) return ''
  return SAFE_ENCODE_RE.test(value) ? value : encodeURIComponent(toUSVString(String(value)))
}

module.exports = DatabasePlugin
