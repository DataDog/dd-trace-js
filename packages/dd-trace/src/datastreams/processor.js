'use strict'

const os = require('os')
const pkg = require('../../../../package.json')

const { LogCollapsingLowestDenseDDSketch } = require('../../../../vendor/dist/@datadog/sketches-js')
const { PATHWAY_HASH, DSM_TRANSACTION_ID, DSM_TRANSACTION_CHECKPOINT } = require('../../../../ext/tags')
const log = require('../log')
const processTags = require('../process-tags')
const propagationHash = require('../propagation-hash')
const telemetryMetrics = require('../telemetry/metrics')
const { computePathwayHash, ENTRY_PARENT_HASH, statsPointKey } = require('./pathway')
const { DataStreamsWriter } = require('./writer')
const { getAmqpMessageSize, getHeadersSize, getMessageSize, getSizeOrZero, PATHWAY_FIELD_BYTES } = require('./size')
const { SchemaBuilder } = require('./schemas/schema_builder')
const { SchemaSampler } = require('./schemas/schema_sampler')
const { TxnTracker } = require('./txn')

// Parent hashes come from inbound headers, so without a bound a caller can grow a bucket without limit.
const MAX_CHECKPOINTS_PER_BUCKET = 2000

const tracerMetrics = telemetryMetrics.manager.namespace('tracers')

class StatsPoint {
  constructor (hash, parentHash, edgeTags) {
    this.hash = hash.readBigUInt64LE()
    this.parentHash = parentHash.readBigUInt64LE()

    this.edgeTags = edgeTags
    this.edgeLatency = new LogCollapsingLowestDenseDDSketch()
    this.pathwayLatency = new LogCollapsingLowestDenseDDSketch()
    this.payloadSize = new LogCollapsingLowestDenseDDSketch()
  }

  addLatencies (checkpoint) {
    // Start times can come from another host's clock, so skew can make these negative.
    const edgeLatencySec = Math.max(0, checkpoint.edgeLatencyNs / 1e9)
    const pathwayLatencySec = Math.max(0, checkpoint.pathwayLatencyNs / 1e9)
    this.edgeLatency.accept(edgeLatencySec)
    this.pathwayLatency.accept(pathwayLatencySec)
    this.payloadSize.accept(checkpoint.payloadSize)
  }

  encode () {
    return {
      Hash: this.hash,
      ParentHash: this.parentHash,
      EdgeTags: this.edgeTags,
      EdgeLatency: this.edgeLatency.toProto(),
      PathwayLatency: this.pathwayLatency.toProto(),
      PayloadSize: this.payloadSize.toProto(),
    }
  }
}

class Backlog {
  constructor ({ offset, ...tags }) {
    this._tags = Object.keys(tags).sort().map(key => `${key}:${tags[key]}`)
    this._hash = this._tags.join(',')
    this._offset = offset
  }

  get hash () { return this._hash }

  get offset () { return this._offset }

  get tags () { return this._tags }

  encode () {
    return {
      Tags: this.tags,
      Value: this.offset,
    }
  }
}

/**
 * Maps checkpoint name strings to single-byte IDs (1–254).
 * ID 0 is reserved; 254 is the maximum number of unique names.
 * Scope is per-processor so IDs are stable across bucket boundaries within a process lifetime.
 */
class CheckpointRegistry {
  /** @type {Map<string, number>} */
  #nameToId = new Map()
  #nextId = 1
  /** @type {Buffer[]} Pre-built [id uint8][nameLen uint8][name bytes] entries, one per registered name. */
  #entryBuffers = []
  /** @type {Buffer | null} Cached concat of #entryBuffers; reset when a new name is added. */
  #encodedKeysCache = null

  /**
   * Returns the byte ID for the given checkpoint name, assigning one if not seen before.
   * Returns undefined when registry is full (254 entries exhausted).
   * @param {string} name
   * @returns {number | undefined}
   */
  getId (name) {
    const existing = this.#nameToId.get(name)
    if (existing !== undefined) return existing
    if (this.#nextId > 254) return
    const id = this.#nextId++
    this.#nameToId.set(name, id)
    // Build the wire entry now with a bounded write so long names never materialise
    // their full UTF-8 encoding — buf.write() stops at the supplied byte limit.
    const nameBuf = Buffer.allocUnsafe(255)
    const nameByteLen = nameBuf.write(name, 0, 255, 'utf8')
    const entry = Buffer.allocUnsafe(2 + nameByteLen)
    entry.writeUInt8(id, 0)
    entry.writeUInt8(nameByteLen, 1)
    nameBuf.copy(entry, 2, 0, nameByteLen)
    this.#entryBuffers.push(entry)
    this.#encodedKeysCache = null
    return id
  }

  /**
   * Returns a Buffer encoding all registered names as [id uint8][nameLen uint8][name bytes].
   * Names are truncated to 255 UTF-8 bytes.
   * Result is cached and only recomputed when new names are registered.
   * @returns {Buffer}
   */
  get encodedKeys () {
    if (this.#encodedKeysCache !== null) return this.#encodedKeysCache
    this.#encodedKeysCache = this.#entryBuffers.length > 0
      ? Buffer.concat(this.#entryBuffers)
      : Buffer.alloc(0)
    return this.#encodedKeysCache
  }
}

class StatsBucket {
  constructor () {
    this._checkpoints = new Map()
    this._backlogs = new Map()
    /** @type {Buffer[]} Accumulated transaction byte chunks, concatenated lazily. */
    this._transactionChunks = []
  }

  get checkpoints () {
    return this._checkpoints
  }

  get backlogs () {
    return this._backlogs
  }

  /**
   * Returns the concatenated transaction bytes, or null if no transactions have been added.
   * Concatenation is deferred to read time to avoid O(N²) copies during accumulation.
   * @returns {Buffer | null}
   */
  get transactions () {
    if (this._transactionChunks.length === 0) return null
    return Buffer.concat(this._transactionChunks)
  }

  /**
   * @param {object} checkpoint
   * @param {Buffer} checkpoint.hash
   * @param {Buffer} checkpoint.parentHash
   * @param {string[]} checkpoint.edgeTags
   * @returns {StatsPoint | undefined} `undefined` when the bucket already holds the maximum number of checkpoints.
   */
  forCheckpoint ({ hash, parentHash, edgeTags }) {
    const key = statsPointKey(hash, edgeTags)
    let checkpoint = this._checkpoints.get(key)
    if (!checkpoint) {
      if (this._checkpoints.size >= MAX_CHECKPOINTS_PER_BUCKET) return
      checkpoint = new StatsPoint(hash, parentHash, edgeTags)
      this._checkpoints.set(key, checkpoint)
    }

    return checkpoint
  }

  /**
   * Appends pre-encoded transaction bytes to this bucket.
   * @param {Buffer} bytes
   */
  addTransaction (bytes) {
    this._transactionChunks.push(bytes)
  }

  /**
   * Conditionally add a backlog to the bucket. If there is currently an offset
   * matching the backlog's tags, overwrite the offset IFF the backlog's offset
   * is greater than the recorded offset.
   *
   * @typedef {{[key: string]: string}} BacklogData
   * @property {number} offset
   *
   * @param {BacklogData} backlogData
   * @returns {Backlog}
   */
  forBacklog (backlogData) {
    const backlog = new Backlog(backlogData)
    const existingBacklog = this._backlogs.get(backlog.hash)
    if (existingBacklog !== undefined && existingBacklog.offset > backlog.offset) {
      return existingBacklog
    }
    this._backlogs.set(backlog.hash, backlog)
    return backlog
  }
}

class TimeBuckets extends Map {
  forTime (time) {
    if (!this.has(time)) {
      this.set(time, new StatsBucket())
    }

    return this.get(time)
  }
}

class DataStreamsProcessor {
  constructor ({
    dataStreams,
    hostname,
    port,
    url,
    env,
    tags,
    version,
    service,
    flushInterval,
    DD_DATA_STREAMS_TXN_ENABLED: txnEnabled,
    DD_DATA_STREAMS_TXN_SAMPLE_RATE: txnSampleRate,
    DD_DATA_STREAMS_TXN_ROTATE_SECONDS: txnRotateSeconds,
    DD_DATA_STREAMS_TXN_MAX_PER_SECOND: txnMaxPerSecond,
    DD_DATA_STREAMS_TXN_ATTRIBUTES: txnAttributes,
  } = {}) {
    this.writer = new DataStreamsWriter({
      hostname,
      port,
      url,
    })
    this.bucketSizeNs = 1e10
    this.buckets = new TimeBuckets()
    this.hostname = os.hostname()
    this.enabled = dataStreams.DD_DATA_STREAMS_ENABLED
    this.env = env
    this.tags = tags || {}
    this.service = service || 'unnamed-nodejs-service'
    this.version = version || ''
    this.sequence = 0
    this.flushInterval = flushInterval
    this._schemaSamplers = {}
    this._checkpointRegistry = new CheckpointRegistry()
    /** @type {TxnTracker | undefined} */
    this._txn = txnEnabled
      ? new TxnTracker({
        sampleRate: txnSampleRate,
        rotateSeconds: txnRotateSeconds,
        maxPerSecond: txnMaxPerSecond,
        attributes: txnAttributes ?? [],
      })
      : undefined

    // `flushInterval === 0` is the "flush on write" sentinel the trace exporter already honors
    // (agent exporter `export()`); a background timer of `0` would instead fire on every event-loop
    // tick, decoupled from when checkpoints are recorded, and a single tick landing while the agent
    // is unreachable drops the bucket for good (it is cleared on serialize). Push on record instead.
    if (this.enabled) this._startTimer()
    globalThis[Symbol.for('dd-trace')].beforeExitHandlers.add(this.onInterval.bind(this))
  }

  _startTimer () {
    if (this.flushInterval === 0 || this.timer) return
    this.timer = setInterval(this.onInterval.bind(this), this.flushInterval)
    this.timer.unref?.()
  }

  /**
   * Starts recording and flushing at runtime. Idempotent; the processor is synchronous
   * and single-threaded, so concurrent callers cannot create a second timer.
   */
  start () {
    if (this.enabled) return
    this.enabled = true
    this._startTimer()
  }

  /**
   * Stops recording at runtime and flushes what was already recorded. Idempotent.
   */
  stop () {
    if (!this.enabled) return
    this.enabled = false
    clearInterval(this.timer)
    this.timer = undefined
    this.onInterval()
  }

  onInterval () {
    const { Stats } = this._serializeBuckets()
    const txn = this._txn?.hasRecords ? this._txn.drain() : undefined
    if (Stats.length === 0 && txn === undefined) return

    const payload = {
      Env: this.env,
      Service: this.service,
      Stats,
      TracerVersion: pkg.version,
      Version: this.version,
      Lang: 'javascript',
      Tags: Object.entries(this.tags).map(([key, value]) => `${key}:${value}`),
    }

    // Add ProcessTags only if feature is enabled and process tags exist
    if (propagationHash.isEnabled() && processTags.serialized) {
      payload.ProcessTags = processTags.serialized.split(',')
    }

    if (txn !== undefined) Object.assign(payload, txn)

    this.writer.flush(payload)
  }

  /**
   * Given a timestamp in nanoseconds, compute and return the closest TimeBucket
   * @param {number} timestamp
   * @returns {StatsBucket}
   */
  bucketFromTimestamp (timestamp) {
    const bucketTime = Math.round(timestamp - (timestamp % this.bucketSizeNs))
    return this.buckets.forTime(bucketTime)
  }

  recordCheckpoint (checkpoint, span = null) {
    if (!this.enabled) return
    const statsPoint = this.bucketFromTimestamp(checkpoint.currentTimestamp).forCheckpoint(checkpoint)
    if (statsPoint === undefined) {
      tracerMetrics.count('data_streams.checkpoints_dropped', ['reason:bucket_full']).inc()
      return
    }
    statsPoint.addLatencies(checkpoint)
    if (span) {
      // StatsPoint already converted the 8-byte Buffer hash to a uint64 BigInt.
      span.setTag(PATHWAY_HASH, statsPoint.hash.toString())
    }
    if (this.flushInterval === 0) this.onInterval()
  }

  /**
   * @param {string[]} edgeTags Direction tag first.
   * @param {import('../opentracing/span')|null} span
   * @param {object|null|undefined} ctx Parent pathway context.
   * @param {number} [payloadSize] Bytes the caller built, before any propagation context.
   * @param {number} [pathwayContextSize] Bytes the pathway context adds to an outbound payload.
   *   Most producers size their payload before this call hands them the context to inject, so they
   *   cannot measure it and take the default estimate. Pass `0` to report the payload alone.
   * @param {object} [carrier] HTTP headers or the Kafka message, read for transaction attributes.
   * @returns {object|undefined}
   */
  setCheckpoint (edgeTags, span, ctx, payloadSize = 0, pathwayContextSize = PATHWAY_FIELD_BYTES, carrier) {
    if (!this.enabled) return
    const nowNs = Date.now() * 1e6
    const direction = edgeTags[0]
    let pathwayStartNs = nowNs
    let edgeStartNs = nowNs
    let parentHash = ENTRY_PARENT_HASH
    let closestOppositeDirectionHash = ENTRY_PARENT_HASH
    let closestOppositeDirectionEdgeStart = nowNs
    // Transaction state follows the parent hash: a same-direction checkpoint continues from the closest
    // opposite-direction one, so sibling produces do not inherit each other's state.
    let parentTxn
    let closestOppositeDirectionTxn
    if (ctx == null) {
      log.debug('Setting DSM Checkpoint with empty parent context.')
    } else {
      pathwayStartNs = ctx.pathwayStartNs
      edgeStartNs = ctx.edgeStartNs
      parentHash = ctx.hash
      closestOppositeDirectionHash = ctx.closestOppositeDirectionHash || ENTRY_PARENT_HASH
      closestOppositeDirectionEdgeStart = ctx.closestOppositeDirectionEdgeStart || nowNs
      closestOppositeDirectionTxn = ctx.closestOppositeDirectionTxn
      if (direction === ctx.previousDirection) {
        parentTxn = ctx.closestOppositeDirectionTxn
        parentHash = ctx.closestOppositeDirectionHash
        if (parentHash === ENTRY_PARENT_HASH) {
          // if the closest hash from opposite direction is the entry hash, that means
          // we produce in a loop, without consuming
          // in that case, we don't want the pathway to be longer and longer, but we want to restart a new pathway.
          edgeStartNs = nowNs
          pathwayStartNs = nowNs
        } else {
          edgeStartNs = ctx.closestOppositeDirectionEdgeStart
        }
      } else {
        parentTxn = ctx.txn
        closestOppositeDirectionHash = parentHash
        closestOppositeDirectionEdgeStart = edgeStartNs
        closestOppositeDirectionTxn = ctx.txn
      }
      log.debug(
        'Setting DSM Checkpoint from extracted parent context with hash: %s and edge tags: %s',
        parentHash,
        edgeTags
      )
    }

    const hash = propagationHash.isEnabled()
      ? computePathwayHash(
        this.service, this.env, edgeTags, parentHash, processTags.serialized, propagationHash.getContainerTagsHash()
      )
      : computePathwayHash(this.service, this.env, edgeTags, parentHash)
    const edgeLatencyNs = nowNs - edgeStartNs
    const pathwayLatencyNs = nowNs - pathwayStartNs
    const dataStreamsContext = {
      hash,
      // start the next hop's edge clock here so edge latency stays per-hop
      edgeStartNs: nowNs,
      pathwayStartNs,
      previousDirection: direction,
      closestOppositeDirectionHash,
      closestOppositeDirectionEdgeStart,
    }
    if (this._txn !== undefined) {
      dataStreamsContext.closestOppositeDirectionTxn = closestOppositeDirectionTxn
      const txn = this._txn.onCheckpoint({
        parent: parentTxn,
        isOrigin: parentHash === ENTRY_PARENT_HASH,
        hash,
        parentHash,
        edgeTags,
        edgeLatencyNs,
        pathwayLatencyNs,
        nowNs,
        carrier,
        span,
      })
      if (txn !== undefined) dataStreamsContext.txn = txn
    }
    if (direction === 'direction:out') {
      payloadSize += pathwayContextSize
    }
    const checkpoint = {
      currentTimestamp: nowNs,
      parentHash,
      hash,
      edgeTags,
      edgeLatencyNs,
      pathwayLatencyNs,
      payloadSize,
    }
    this.recordCheckpoint(checkpoint, span)
    return dataStreamsContext
  }

  recordOffset ({ timestamp, ...backlogData }) {
    if (!this.enabled) return
    const backlog = this.bucketFromTimestamp(timestamp).forBacklog(backlogData)
    if (this.flushInterval === 0) this.onInterval()
    return backlog
  }

  setOffset (offsetObj) {
    if (!this.enabled) return
    const nowNs = Date.now() * 1e6
    const backlogData = {
      ...offsetObj,
      timestamp: nowNs,
    }
    this.recordOffset(backlogData)
  }

  /**
   * Records a transaction ID at a named checkpoint using the binary wire format shared with Go/Java tracers.
   *
   * Wire format per entry: [checkpointId uint8][timestamp int64 big-endian 8 bytes][idLen uint8][id bytes]
   *
   * @param {string} transactionId - Truncated to 255 UTF-8 bytes.
   * @param {string} checkpointName - Mapped to a stable 1-byte ID; silently dropped if registry full.
   * @param {import('../opentelemetry/span').Span|null} [span] - Active span to tag with DSM transaction metadata.
   */
  trackTransaction (transactionId, checkpointName, span = null) {
    if (!this.enabled) {
      log.warn('trackTransaction called but Data Streams Monitoring is disabled. Transaction will not be tracked.')
      return
    }

    const checkpointId = this._checkpointRegistry.getId(checkpointName)
    if (checkpointId === undefined) return

    const idBytes = Buffer.from(transactionId, 'utf8').subarray(0, 255)
    // Multiply as BigInt to avoid precision loss past MAX_SAFE_INTEGER
    const timestampNs = BigInt(Date.now()) * 1_000_000n

    const entry = Buffer.alloc(1 + 8 + 1 + idBytes.length)
    entry.writeUInt8(checkpointId, 0)
    entry.writeBigInt64BE(timestampNs, 1)
    entry.writeUInt8(idBytes.length, 9)
    idBytes.copy(entry, 10)

    // Number() cast is safe here: 10s bucket granularity tolerates ~0.5ns precision loss
    this.bucketFromTimestamp(Number(timestampNs)).addTransaction(entry)

    if (this.flushInterval === 0) this.onInterval()

    if (span) {
      span.setTag(DSM_TRANSACTION_ID, transactionId)
      span.setTag(DSM_TRANSACTION_CHECKPOINT, checkpointName)
    }
  }

  _serializeBuckets () {
    // TimeBuckets
    const serializedBuckets = []
    const registrySnapshot = this._checkpointRegistry.encodedKeys

    for (const [timeNs, bucket] of this.buckets.entries()) {
      const points = []

      // bucket: StatsBucket
      // stats: StatsPoint
      for (const stats of bucket._checkpoints.values()) {
        points.push(stats.encode())
      }

      const backlogs = []
      for (const backlog of bucket._backlogs.values()) {
        backlogs.push(backlog.encode())
      }

      const serializedBucket = {
        Start: BigInt(timeNs),
        Duration: BigInt(this.bucketSizeNs),
        Stats: points,
        Backlogs: backlogs,
      }

      const transactions = bucket.transactions
      if (transactions !== null) {
        serializedBucket.Transactions = transactions
        serializedBucket.TransactionCheckpointIds = registrySnapshot
      }

      serializedBuckets.push(serializedBucket)
    }

    this.buckets.clear()

    return {
      Stats: serializedBuckets,
    }
  }

  setUrl (url) {
    this.writer.setUrl(url)
  }

  trySampleSchema (topic) {
    const nowMs = Date.now()

    if (!this._schemaSamplers[topic]) {
      this._schemaSamplers[topic] = new SchemaSampler()
    }

    const sampler = this._schemaSamplers[topic]
    return sampler.trySample(nowMs)
  }

  canSampleSchema (topic) {
    const nowMs = Date.now()

    if (!this._schemaSamplers[topic]) {
      this._schemaSamplers[topic] = new SchemaSampler()
    }

    const sampler = this._schemaSamplers[topic]
    return sampler.canSample(nowMs)
  }

  getSchema (schemaName, iterator) {
    return SchemaBuilder.getSchema(schemaName, iterator)
  }
}

module.exports = {
  CheckpointRegistry,
  DataStreamsProcessor,
  StatsPoint,
  StatsBucket,
  Backlog,
  TimeBuckets,
  getMessageSize,
  getHeadersSize,
  getSizeOrZero,
  getAmqpMessageSize,
  ENTRY_PARENT_HASH,
}
