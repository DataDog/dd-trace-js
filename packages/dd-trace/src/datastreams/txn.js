'use strict'

// DSM transaction discovery.
//
// 1. Discovery: a small, rotating share of pathway origins is sampled. A sampled message carries a trail id and a
//    hop vector (per-hop edge latencies) in an extension of the pathway context, so every checkpoint holds the
//    message's whole history and can report it on its own.
// 2. Watch rules (Remote Config product DSM_TXN_WATCH) are tested where a message is seen with a matching attribute.
//    A match sets the "tracked" flag, which every later checkpoint honors, so the tracked subset is recorded end to
//    end at 100%.
//
// Records are buffered here and drained into the regular DSM stats payload by the processor.

const { randomBytes } = require('node:crypto')

const { encodeVarintInto, decodeVarint } = require('./encoding')

const EXT_MAGIC = 0xD5
const EXT_VERSION = 1
const EXT_HEADER_BYTES = 14
const FLAG_SAMPLED = 1
const FLAG_TRACKED = 2
const FLAG_TRUNCATED = 4
const MAX_HOPS = 16
const MAX_VARINT_BYTES = 9
const MAX_BUFFERED_RECORDS = 10_000
const MAX_TRACKED_ORIGINS = 10_000
const HTTP_HEADER_PREFIX = 'http.header.'
const KAFKA_HEADER_PREFIX = 'kafka.header.'

/**
 * @typedef {{ id: number, attribute: string, op?: 'eq' | 'prefix' | 'in', value?: string, values?: string[] }} TxnRule
 * @typedef {{ flags: number, trailId: Buffer, ruleId: number, hops: number[] }} TxnState
 */

// Watch rules come from Remote Config, possibly in several configs, and are shared by every processor.
/** @type {Map<string, TxnRule[]>} */
const rulesByConfig = new Map()
/** @type {TxnRule[]} */
let activeRules = []

/**
 * @param {string} configId
 * @param {unknown} rules
 */
function setRules (configId, rules) {
  if (Array.isArray(rules)) {
    rulesByConfig.set(configId, rules.filter(isValidRule))
  } else {
    rulesByConfig.delete(configId)
  }
  activeRules = [...rulesByConfig.values()].flat()
}

/**
 * @param {unknown} rule
 * @returns {rule is TxnRule}
 */
function isValidRule (rule) {
  if (rule === null || typeof rule !== 'object') return false
  const { id, attribute, op = 'eq', value, values } = /** @type {Record<string, unknown>} */ (rule)
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0 || id > 0xFF_FF || typeof attribute !== 'string') {
    return false
  }
  if (op === 'in') return Array.isArray(values) && values.every(entry => typeof entry === 'string')
  return (op === 'eq' || op === 'prefix') && typeof value === 'string'
}

class TxnTracker {
  #sampleRate
  #rotateMs
  #maxPerSecond
  #configuredAttributes
  /** @type {object[]} */
  #records = []
  #dropped = 0
  #stats = { origins: 0, sampled: 0, tracked: 0, records: 0, extBytes: 0 }
  // The first origin of each pathway in every rotation window is sampled, so rare pathways get examples.
  /** @type {Map<string, number>} */
  #lastSampledByOrigin = new Map()
  #windowSecond = 0
  #windowCount = 0

  /**
   * @param {object} options
   * @param {number} options.sampleRate Share of origins sampled, from 0 to 1.
   * @param {number} options.rotateSeconds Each pathway origin is sampled at least once per this many seconds.
   * @param {number} options.maxPerSecond Upper bound on sampled origins per second.
   * @param {string[]} options.attributes Attribute keys read from carriers and reported with records.
   */
  constructor ({ sampleRate, rotateSeconds, maxPerSecond, attributes }) {
    this.#sampleRate = sampleRate
    this.#rotateMs = rotateSeconds * 1000
    this.#maxPerSecond = maxPerSecond
    this.#configuredAttributes = attributes
  }

  /**
   * Called from DataStreamsProcessor#setCheckpoint. Returns the state to carry downstream, if any.
   *
   * @param {object} checkpoint
   * @param {TxnState | undefined} checkpoint.parent State decoded from, or carried by, the parent context.
   * @param {boolean} checkpoint.isOrigin
   * @param {Buffer} checkpoint.hash
   * @param {Buffer} checkpoint.parentHash
   * @param {string[]} checkpoint.edgeTags
   * @param {number} checkpoint.edgeLatencyNs
   * @param {number} checkpoint.pathwayLatencyNs
   * @param {number} checkpoint.nowNs
   * @param {object} [checkpoint.carrier] HTTP headers or the Kafka message the checkpoint is for.
   * @param {import('../opentracing/span') | null} [checkpoint.span]
   * @returns {TxnState | undefined}
   */
  onCheckpoint (checkpoint) {
    const { parent, isOrigin, hash, parentHash, edgeTags, edgeLatencyNs, pathwayLatencyNs, nowNs, carrier, span } =
      checkpoint
    if (isOrigin) this.#stats.origins++
    const rules = activeRules
    if (parent === undefined && rules.length === 0 && !isOrigin) return

    const tracked = parent !== undefined && (parent.flags & FLAG_TRACKED) !== 0
    // Attributes are read only when they can be used: a rule may match, or the record will carry them.
    const readForRules = rules.length > 0 && !tracked
    let attributes = readForRules ? this.#readAttributes(carrier, edgeTags, rules) : undefined

    const nowMs = Math.round(nowNs / 1e6)
    let txn = parent === undefined
      ? undefined
      : { flags: parent.flags, trailId: parent.trailId, ruleId: parent.ruleId, hops: parent.hops }
    let trackingStartedHere = false

    if (!tracked) {
      const rule = matchRule(rules, attributes)
      if (rule !== undefined) {
        txn ??= newState()
        txn.flags |= FLAG_TRACKED
        txn.ruleId = rule.id
        trackingStartedHere = true
        this.#stats.tracked++
      }
    }
    // Sampling is independent of rules, so a watched value stays visible to discovery.
    if (isOrigin && this.#sampleOrigin(hash.toString('hex'), nowMs)) {
      txn ??= newState()
      txn.flags |= FLAG_SAMPLED
      this.#stats.sampled++
    }
    if (txn === undefined) return
    if (!readForRules) attributes = this.#readAttributes(carrier, edgeTags, rules)

    const edgeMs = Math.max(0, Math.round(edgeLatencyNs / 1e6))
    if (txn.hops.length < MAX_HOPS) {
      txn.hops = [...txn.hops, edgeMs]
    } else {
      txn.flags |= FLAG_TRUNCATED
    }
    if (edgeTags[0] === 'direction:out') this.#stats.extBytes += extensionSize(txn)

    if (this.#records.length < MAX_BUFFERED_RECORDS) {
      const spanContext = span?.context()
      this.#records.push({
        TrailId: txn.trailId.toString('hex'),
        Sampled: (txn.flags & FLAG_SAMPLED) !== 0,
        Tracked: (txn.flags & FLAG_TRACKED) !== 0,
        Truncated: (txn.flags & FLAG_TRUNCATED) !== 0,
        TrackingStartedHere: trackingStartedHere,
        RuleId: txn.ruleId,
        Hash: hash.readBigUInt64LE(),
        ParentHash: parentHash.readBigUInt64LE(),
        EdgeTags: edgeTags,
        Origin: isOrigin,
        HopsMs: txn.hops,
        EdgeLatencyMs: edgeMs,
        PathwayLatencyMs: Math.max(0, Math.round(pathwayLatencyNs / 1e6)),
        TimestampMs: nowMs,
        Attributes: attributes ?? {},
        TraceId: spanContext?.toTraceId() ?? '',
        SpanId: spanContext?.toSpanId() ?? '',
      })
      this.#stats.records++
    } else {
      this.#dropped++
    }
    return txn
  }

  get hasRecords () {
    return this.#records.length > 0 || this.#dropped > 0
  }

  /**
   * Fields to merge into the stats payload. Empties the buffer.
   */
  drain () {
    const fields = { TxnRecords: this.#records, TxnDropped: this.#dropped, TxnStats: { ...this.#stats } }
    this.#records = []
    this.#dropped = 0
    return fields
  }

  /**
   * @param {object | undefined} carrier
   * @param {string[]} edgeTags
   * @param {TxnRule[]} rules
   * @returns {Record<string, string> | undefined}
   */
  #readAttributes (carrier, edgeTags, rules) {
    if (carrier == null) return
    const type = edgeTags.includes('type:http') ? 'http' : edgeTags.includes('type:kafka') ? 'kafka' : undefined
    if (type === undefined) return
    /** @type {Record<string, string> | undefined} */
    let attributes
    for (const key of this.#configuredAttributes) attributes = addAttribute(attributes, type, carrier, key)
    for (const { attribute } of rules) attributes = addAttribute(attributes, type, carrier, attribute)
    return attributes
  }

  /**
   * @param {string} originKey
   * @param {number} nowMs
   */
  #sampleOrigin (originKey, nowMs) {
    const second = Math.floor(nowMs / 1000)
    if (second !== this.#windowSecond) {
      this.#windowSecond = second
      this.#windowCount = 0
    }
    if (this.#windowCount >= this.#maxPerSecond) return false
    const last = this.#lastSampledByOrigin.get(originKey)
    const take = last === undefined || nowMs - last >= this.#rotateMs || Math.random() < this.#sampleRate
    if (take) {
      this.#windowCount++
      if (this.#lastSampledByOrigin.size >= MAX_TRACKED_ORIGINS) this.#lastSampledByOrigin.clear()
      this.#lastSampledByOrigin.set(originKey, nowMs)
    }
    return take
  }
}

function newState () {
  return { flags: 0, trailId: randomBytes(8), ruleId: 0, hops: [] }
}

/**
 * @param {TxnRule[]} rules
 * @param {Record<string, string> | undefined} attributes
 */
function matchRule (rules, attributes) {
  if (attributes === undefined) return
  for (const rule of rules) {
    const value = attributes[rule.attribute]
    if (value === undefined) continue
    if (rule.op === 'prefix'
      ? value.startsWith(/** @type {string} */ (rule.value))
      : rule.op === 'in'
        ? /** @type {string[]} */ (rule.values).includes(value)
        : value === rule.value) {
      return rule
    }
  }
}

/**
 * @param {Record<string, string> | undefined} attributes
 * @param {'http' | 'kafka'} type
 * @param {object} carrier
 * @param {string} key
 * @returns {Record<string, string> | undefined}
 */
function addAttribute (attributes, type, carrier, key) {
  if (attributes?.[key] !== undefined) return attributes
  const value = readAttribute(type, carrier, key)
  if (value === undefined) return attributes
  attributes ??= {}
  attributes[key] = value
  return attributes
}

/**
 * @param {'http' | 'kafka'} type
 * @param {object} carrier
 * @param {string} key
 * @returns {string | undefined}
 */
function readAttribute (type, carrier, key) {
  if (type === 'http') {
    if (!key.startsWith(HTTP_HEADER_PREFIX)) return
    return stringValue(carrier[key.slice(HTTP_HEADER_PREFIX.length).toLowerCase()])
  }
  if (key === 'kafka.key') return stringValue(carrier.key)
  if (key.startsWith(KAFKA_HEADER_PREFIX)) return stringValue(carrier.headers?.[key.slice(KAFKA_HEADER_PREFIX.length)])
}

/**
 * @param {unknown} value
 */
function stringValue (value) {
  if (Array.isArray(value)) value = value[0]
  if (value == null) return
  return Buffer.isBuffer(value) ? value.toString() : String(value)
}

/**
 * @param {TxnState} txn
 */
function extensionSize (txn) {
  let size = EXT_HEADER_BYTES
  for (const hop of txn.hops) {
    let double = hop * 2
    size++
    while (double > 0x7F) {
      double = Math.floor(double / 128)
      size++
    }
  }
  return size
}

/**
 * Bytes appended after the base pathway context:
 * [magic][version][flags][trail id 8B][rule id u16 BE][hop count][hop latencies, zig-zag varint ms...]
 *
 * @param {TxnState | undefined} txn
 * @returns {Buffer | undefined}
 */
function encodeExtension (txn) {
  if (txn === undefined) return
  const buffer = Buffer.allocUnsafe(EXT_HEADER_BYTES + txn.hops.length * MAX_VARINT_BYTES)
  buffer[0] = EXT_MAGIC
  buffer[1] = EXT_VERSION
  buffer[2] = txn.flags
  txn.trailId.copy(buffer, 3)
  buffer.writeUInt16BE(txn.ruleId & 0xFF_FF, 11)
  buffer[13] = txn.hops.length
  let offset = EXT_HEADER_BYTES
  for (const hop of txn.hops) offset = encodeVarintInto(buffer, offset, hop)
  return buffer.subarray(0, offset)
}

/**
 * @param {Buffer} bytes The whole pathway context.
 * @param {number} offset Where the extension starts.
 * @returns {TxnState | undefined} `undefined` when absent, from a newer version, or malformed.
 */
function decodeExtension (bytes, offset) {
  if (bytes.length - offset < EXT_HEADER_BYTES || bytes[offset] !== EXT_MAGIC || bytes[offset + 1] !== EXT_VERSION) {
    return
  }
  const count = bytes[offset + 13]
  if (count > MAX_HOPS) return
  const hops = []
  let next = offset + EXT_HEADER_BYTES
  for (let i = 0; i < count; i++) {
    const [value, after] = decodeVarint(bytes, next)
    if (value === undefined || value < 0) return
    hops.push(value)
    next = after
  }
  return {
    flags: bytes[offset + 2] & (FLAG_SAMPLED | FLAG_TRACKED | FLAG_TRUNCATED),
    trailId: Buffer.from(bytes.subarray(offset + 3, offset + 11)),
    ruleId: bytes.readUInt16BE(offset + 11),
    hops,
  }
}

module.exports = {
  TxnTracker,
  setRules,
  encodeExtension,
  decodeExtension,
  FLAG_SAMPLED,
  FLAG_TRACKED,
  FLAG_TRUNCATED,
  MAX_HOPS,
}
