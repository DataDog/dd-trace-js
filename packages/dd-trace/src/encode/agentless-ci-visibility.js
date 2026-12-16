'use strict'
const { version: ddTraceVersion } = require('../../../../package.json')
const { ITR_CORRELATION_ID, TEST_LEVELS_METADATA } = require('../../src/plugins/util/test')
const id = require('../../src/id')
const {
  distributionMetric,
  incrementCountMetric,
  monotonicNow,
  TELEMETRY_ENDPOINT_PAYLOAD_DROPPED,
  TELEMETRY_ENDPOINT_PAYLOAD_EVENTS_COUNT,
  TELEMETRY_ENDPOINT_PAYLOAD_SERIALIZATION_MS,
} = require('../ci-visibility/telemetry')
const log = require('../log')
const { MsgpackChunk, OverflowError } = require('../msgpack')
const { AgentEncoder, STRING_CACHE_BYPASS_LIMIT } = require('./0.4')
const {
  truncateSpan,
  normalizeSpan,
  MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION,
} = require('./tags-processors')

const ENCODING_VERSION = 1
const ALLOWED_CONTENT_TYPES = new Set(['test_session_end', 'test_module_end', 'test_suite_end', 'test'])
const ALLOWED_METADATA_TARGETS = new Set([...ALLOWED_CONTENT_TYPES, TEST_LEVELS_METADATA])

const TEST_SUITE_KEYS_LENGTH = 12
const TEST_MODULE_KEYS_LENGTH = 11
const TEST_SESSION_KEYS_LENGTH = 10
const TEST_AND_SPAN_KEYS_LENGTH = 11
const EVENT_KEYS_LENGTH = 3

const INTAKE_SOFT_LIMIT = 2 * 1024 * 1024 // 2 MiB
// Datadog Event Platform `/api/v2/citestcycle` rejects uncompressed payloads
// above 5 MiB with a non-retriable HTTP 413.
const INTAKE_MAX_PAYLOAD_SIZE = 5 * 1024 * 1024 // 5 MiB

const TELEMETRY_TEST_CYCLE_TAGS = { endpoint: 'test_cycle' }
const TELEMETRY_DROPPED_LIMIT_TAGS = {
  endpoint: 'test_cycle',
  statusCode: undefined,
  errorType: 'encoder_limit',
}

// Prefix is ~1 KB in practice; `MsgpackChunk` resizes on overflow.
const PREFIX_CHUNK_INITIAL_SIZE = 2048

/**
 * @param {string} key fixstr key, must be < 32 UTF-8 bytes.
 * @returns {Buffer}
 */
function buildKey (key) {
  const length = Buffer.byteLength(key)
  const buffer = Buffer.allocUnsafe(length + 1)
  buffer[0] = length | 0xA0
  buffer.utf8Write(key, 1, length)
  return buffer
}

const KEY_TYPE = buildKey('type')
const KEY_VERSION = buildKey('version')
const KEY_CONTENT = buildKey('content')
const KEY_TRACE_ID = buildKey('trace_id')
const KEY_SPAN_ID = buildKey('span_id')
const KEY_PARENT_ID = buildKey('parent_id')
const KEY_TEST_SESSION_ID = buildKey('test_session_id')
const KEY_TEST_MODULE_ID = buildKey('test_module_id')
const KEY_TEST_SUITE_ID = buildKey('test_suite_id')
const KEY_ITR_CORRELATION_ID = buildKey(ITR_CORRELATION_ID)
const KEY_ERROR = buildKey('error')
const KEY_NAME = buildKey('name')
const KEY_SERVICE = buildKey('service')
const KEY_RESOURCE = buildKey('resource')
const KEY_START = buildKey('start')
const KEY_DURATION = buildKey('duration')
// Precomputed `[KEY_META, 0xDF]` so `#encodeFilteredMeta` emits the key and map32 header in one reserve.
const KEY_META_PREFIX = Buffer.concat([buildKey('meta'), Buffer.from([0xDF])])
const KEY_METRICS = buildKey('metrics')

function isAllowedMetadataTarget (target) {
  return ALLOWED_METADATA_TARGETS.has(target)
}

function isEncodableMetadataValue (value) {
  return typeof value === 'string' || typeof value === 'number'
}

function truncateTestLevelMetadataValue (value) {
  if (typeof value !== 'string' || value.length <= MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION) {
    return value
  }
  return `${value.slice(0, MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION)}...`
}

function truncateTestLevelMetadataTags (tags) {
  const truncatedTags = {}
  let hasTags = false
  for (const key of Object.keys(tags)) {
    const value = truncateTestLevelMetadataValue(tags[key])
    if (!isEncodableMetadataValue(value)) continue
    truncatedTags[key] = value
    hasTags = true
  }
  return hasTags ? truncatedTags : undefined
}

class AgentlessCiVisibilityEncoder extends AgentEncoder {
  #writer
  #cachedTestLevelsSource
  #cachedTestLevelsLookup
  #cachedPrefixSize
  #cachedEnv
  #cachedRuntimeId
  #cachedMetadataTags
  #cachedWildcardMetadataTags

  constructor (writer, { tags }) {
    super(writer, INTAKE_SOFT_LIMIT)
    this.#writer = writer
    // Holds a reference to the live `tags` object (instead of copying `env`/`runtime-id` out of it)
    // so a later change (e.g. a MicroVM clone resume) is picked up at flush time.
    this.tags = tags

    // Used to keep track of the number of encoded events to update the
    // length of `payload.events` when calling `makePayload`
    this._eventCount = 0

    this.metadataTags = {}
    this.wildcardMetadataTags = {}

    this.reset()
  }

  count () {
    return this._eventCount
  }

  addMetadataTags (tags) {
    this.#cachedPrefixSize = undefined

    if (tags['*']) {
      this.wildcardMetadataTags = {
        ...this.wildcardMetadataTags,
        ...tags['*'],
      }
    }

    for (const target of Object.keys(tags)) {
      if (target === '*' || !tags[target] || !isAllowedMetadataTarget(target)) continue

      const targetTags = target === TEST_LEVELS_METADATA
        ? truncateTestLevelMetadataTags(tags[target])
        : tags[target]
      if (!targetTags) continue

      this.metadataTags[target] = {
        ...this.metadataTags[target],
        ...targetTags,
      }
    }
  }

  /**
   * Encodes an event's `meta` key and map in a single pass while truncating overlong
   * string values and skipping keys hoisted to the event root or deduplicated into
   * `metadata.test_levels`. Avoids `delete` mutations that force span `meta` objects
   * into V8 dictionary mode and inlines `_stringMap` lookups for one reserve per entry.
   *
   * @param {MsgpackChunk} bytes
   * @param {Record<string, unknown>} meta
   * @param {boolean} skipHoistedIds
   * @param {boolean} skipItrCorrelationId
   * @param {Map<string, string|number>|undefined} testLevelsMetadataTags
   */
  #encodeFilteredMeta (bytes, meta, skipHoistedIds, skipItrCorrelationId, testLevelsMetadataTags) {
    const headerOffset = bytes.length
    const keyPrefixLen = KEY_META_PREFIX.length
    bytes.reserve(keyPrefixLen + 4)
    bytes.buffer.set(KEY_META_PREFIX, headerOffset)
    const countOffset = headerOffset + keyPrefixLen

    const stringMap = this._stringMap
    const keys = Object.keys(meta)
    let count = 0
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]
      let entryValue = meta[key]
      const isString = typeof entryValue === 'string'
      if (!isString && typeof entryValue !== 'number') continue

      if (entryValue) {
        if (skipHoistedIds && (
          key === 'test_session_id' ||
          key === 'test_module_id' ||
          key === 'test_suite_id'
        )) continue
        if (skipItrCorrelationId && key === ITR_CORRELATION_ID) continue
      }

      if (isString && entryValue.length > MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION) {
        entryValue = `${entryValue.slice(0, MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION)}...`
      }

      if (testLevelsMetadataTags !== undefined && testLevelsMetadataTags.get(key) === entryValue) {
        continue
      }

      const keyEntry = stringMap[key] ?? this._cacheString(key)
      const keyEntryLen = keyEntry.length
      const writeOffset = bytes.length

      if (isString) {
        if (entryValue.length > STRING_CACHE_BYPASS_LIMIT) {
          bytes.reserve(keyEntryLen)
          bytes.buffer.set(keyEntry, writeOffset)
          bytes.write(entryValue)
        } else {
          const valueEntry = stringMap[entryValue] ?? this._cacheString(entryValue)
          bytes.reserve(keyEntryLen + valueEntry.length)
          const target = bytes.buffer
          target.set(keyEntry, writeOffset)
          target.set(valueEntry, writeOffset + keyEntryLen)
        }
      } else {
        bytes.reserve(keyEntryLen + 9)
        const target = bytes.buffer
        target.set(keyEntry, writeOffset)
        target[writeOffset + keyEntryLen] = 0xCB
        bytes.view.setFloat64(writeOffset + keyEntryLen + 1, entryValue)
      }
      count++
    }

    const target = bytes.buffer
    target[countOffset] = count >>> 24
    target[countOffset + 1] = count >>> 16
    target[countOffset + 2] = count >>> 8
    target[countOffset + 3] = count
  }

  _encodeTestSuite (bytes, content, testLevelsMetadataTags) {
    let keysLength = TEST_SUITE_KEYS_LENGTH
    const itrCorrelationId = truncateTestLevelMetadataValue(content.meta[ITR_CORRELATION_ID])
    if (itrCorrelationId) {
      keysLength++
    }

    bytes.writeMapPrefix(keysLength)
    bytes.set(KEY_TYPE)
    this._encodeString(bytes, content.type)

    bytes.set(KEY_TEST_SESSION_ID)
    this._encodeId(bytes, content.trace_id)

    bytes.set(KEY_TEST_MODULE_ID)
    this._encodeId(bytes, content.parent_id)

    bytes.set(KEY_TEST_SUITE_ID)
    this._encodeId(bytes, content.span_id)

    if (itrCorrelationId) {
      bytes.set(KEY_ITR_CORRELATION_ID)
      this._encodeString(bytes, itrCorrelationId)
    }

    bytes.set(KEY_ERROR)
    bytes.writeNumber(content.error)
    bytes.set(KEY_NAME)
    this._encodeString(bytes, content.name)
    bytes.set(KEY_SERVICE)
    this._encodeString(bytes, content.service)
    bytes.set(KEY_RESOURCE)
    this._encodeString(bytes, content.resource)
    bytes.set(KEY_START)
    bytes.writeNumber(content.start)
    bytes.set(KEY_DURATION)
    bytes.writeNumber(content.duration)
    this.#encodeFilteredMeta(bytes, content.meta, false, Boolean(itrCorrelationId), testLevelsMetadataTags)
    bytes.set(KEY_METRICS)
    this._encodeMap(bytes, content.metrics)
  }

  _encodeTestModule (bytes, content, testLevelsMetadataTags) {
    bytes.writeMapPrefix(TEST_MODULE_KEYS_LENGTH)
    bytes.set(KEY_TYPE)
    this._encodeString(bytes, content.type)

    bytes.set(KEY_TEST_SESSION_ID)
    this._encodeId(bytes, content.trace_id)

    bytes.set(KEY_TEST_MODULE_ID)
    this._encodeId(bytes, content.span_id)

    bytes.set(KEY_ERROR)
    bytes.writeNumber(content.error)
    bytes.set(KEY_NAME)
    this._encodeString(bytes, content.name)
    bytes.set(KEY_SERVICE)
    this._encodeString(bytes, content.service)
    bytes.set(KEY_RESOURCE)
    this._encodeString(bytes, content.resource)
    bytes.set(KEY_START)
    bytes.writeNumber(content.start)
    bytes.set(KEY_DURATION)
    bytes.writeNumber(content.duration)
    this.#encodeFilteredMeta(bytes, content.meta, false, false, testLevelsMetadataTags)
    bytes.set(KEY_METRICS)
    this._encodeMap(bytes, content.metrics)
  }

  _encodeTestSession (bytes, content, testLevelsMetadataTags) {
    bytes.writeMapPrefix(TEST_SESSION_KEYS_LENGTH)
    bytes.set(KEY_TYPE)
    this._encodeString(bytes, content.type)

    bytes.set(KEY_TEST_SESSION_ID)
    this._encodeId(bytes, content.trace_id)

    bytes.set(KEY_ERROR)
    bytes.writeNumber(content.error)
    bytes.set(KEY_NAME)
    this._encodeString(bytes, content.name)
    bytes.set(KEY_SERVICE)
    this._encodeString(bytes, content.service)
    bytes.set(KEY_RESOURCE)
    this._encodeString(bytes, content.resource)
    bytes.set(KEY_START)
    bytes.writeNumber(content.start)
    bytes.set(KEY_DURATION)
    bytes.writeNumber(content.duration)
    this.#encodeFilteredMeta(bytes, content.meta, false, false, testLevelsMetadataTags)
    bytes.set(KEY_METRICS)
    this._encodeMap(bytes, content.metrics)
  }

  _encodeEventContent (bytes, content, testLevelsMetadataTags) {
    const meta = content.meta
    const testSessionId = meta.test_session_id
    const testModuleId = meta.test_module_id
    const testSuiteId = meta.test_suite_id
    const itrCorrelationId = truncateTestLevelMetadataValue(meta[ITR_CORRELATION_ID])

    let totalKeysLength = TEST_AND_SPAN_KEYS_LENGTH
    if (testSessionId) totalKeysLength += 1
    if (testModuleId) totalKeysLength += 1
    if (testSuiteId) totalKeysLength += 1
    if (itrCorrelationId) totalKeysLength += 1
    if (content.type) totalKeysLength += 1

    bytes.writeMapPrefix(totalKeysLength)
    if (content.type) {
      bytes.set(KEY_TYPE)
      this._encodeString(bytes, content.type)
    }
    bytes.set(KEY_TRACE_ID)
    this._encodeId(bytes, content.trace_id)
    bytes.set(KEY_SPAN_ID)
    this._encodeId(bytes, content.span_id)
    bytes.set(KEY_PARENT_ID)
    this._encodeId(bytes, content.parent_id)
    bytes.set(KEY_NAME)
    this._encodeString(bytes, content.name)
    bytes.set(KEY_RESOURCE)
    this._encodeString(bytes, content.resource)
    bytes.set(KEY_SERVICE)
    this._encodeString(bytes, content.service)
    bytes.set(KEY_ERROR)
    bytes.writeNumber(content.error)
    bytes.set(KEY_START)
    bytes.writeNumber(content.start)
    bytes.set(KEY_DURATION)
    bytes.writeNumber(content.duration)

    if (testSessionId) {
      bytes.set(KEY_TEST_SESSION_ID)
      this._encodeId(bytes, id(testSessionId, 10))
    }

    if (testModuleId) {
      bytes.set(KEY_TEST_MODULE_ID)
      this._encodeId(bytes, id(testModuleId, 10))
    }

    if (testSuiteId) {
      bytes.set(KEY_TEST_SUITE_ID)
      this._encodeId(bytes, id(testSuiteId, 10))
    }

    if (itrCorrelationId) {
      bytes.set(KEY_ITR_CORRELATION_ID)
      this._encodeString(bytes, itrCorrelationId)
    }

    this.#encodeFilteredMeta(bytes, meta, true, Boolean(itrCorrelationId), testLevelsMetadataTags)
    bytes.set(KEY_METRICS)
    this._encodeMap(bytes, content.metrics)
  }

  _encodeEvent (bytes, type, version, content, testLevelsMetadataTags) {
    bytes.writeMapPrefix(EVENT_KEYS_LENGTH)
    bytes.set(KEY_TYPE)
    this._encodeString(bytes, type)

    bytes.set(KEY_VERSION)
    bytes.writeNumber(version)

    bytes.set(KEY_CONTENT)
    if (type === 'span') {
      this._encodeEventContent(bytes, content)
    } else if (type === 'test') {
      this._encodeEventContent(bytes, content, testLevelsMetadataTags)
    } else if (type === 'test_suite_end') {
      this._encodeTestSuite(bytes, content, testLevelsMetadataTags)
    } else if (type === 'test_module_end') {
      this._encodeTestModule(bytes, content, testLevelsMetadataTags)
    } else if (type === 'test_session_end') {
      this._encodeTestSession(bytes, content, testLevelsMetadataTags)
    }
  }

  #getPrefixSize () {
    const env = this.tags.env
    const runtimeId = this.tags['runtime-id']
    if (
      this.#cachedPrefixSize === undefined ||
      this.#cachedEnv !== env ||
      this.#cachedRuntimeId !== runtimeId ||
      this.#cachedMetadataTags !== this.metadataTags ||
      this.#cachedWildcardMetadataTags !== this.wildcardMetadataTags
    ) {
      const prefixBytes = new MsgpackChunk(PREFIX_CHUNK_INITIAL_SIZE)
      try {
        this._encodePayloadStart(prefixBytes)
        this.#cachedPrefixSize = prefixBytes.length
      } catch (error) {
        if (error.code !== 'ERR_MSGPACK_CHUNK_OVERFLOW') throw error
        this.#resetStringCache()
        this.#cachedPrefixSize = Infinity
      }
      this.#cachedEnv = env
      this.#cachedRuntimeId = runtimeId
      this.#cachedMetadataTags = this.metadataTags
      this.#cachedWildcardMetadataTags = this.wildcardMetadataTags
    }
    return this.#cachedPrefixSize
  }

  #getTestLevelsLookup () {
    const testLevelsSource = this.metadataTags[TEST_LEVELS_METADATA]
    if (testLevelsSource !== this.#cachedTestLevelsSource) {
      this.#cachedTestLevelsSource = testLevelsSource
      this.#cachedTestLevelsLookup = testLevelsSource
        ? new Map(Object.entries(testLevelsSource))
        : undefined
    }
    return this.#cachedTestLevelsLookup
  }

  #resetStringCache () {
    this._stringCount = 0
    this._stringBytes.reset()
    this._stringMap = Object.create(null)
    this._cacheString('')
  }

  #flush () {
    const flushStart = monotonicNow()
    this.#writer.flush()
    return monotonicNow() - flushStart
  }

  /**
   * @param {string} type
   * @param {number} size
   * @param {string} [overflowMessage]
   */
  #recordDroppedEvent (type, size, overflowMessage) {
    incrementCountMetric(TELEMETRY_ENDPOINT_PAYLOAD_DROPPED, TELEMETRY_DROPPED_LIMIT_TAGS)
    if (overflowMessage) {
      log.error('Dropping CI Visibility %s event: %s', type, overflowMessage)
    } else {
      log.error(
        'Dropping CI Visibility %s event: encoded size (%d bytes) exceeds %d byte intake payload limit',
        type,
        size,
        INTAKE_MAX_PAYLOAD_SIZE
      )
    }
  }

  encode (trace) {
    const startTime = monotonicNow()
    let flushDurationMs = 0
    let stringBufferAtStart = this._stringBytes.buffer
    let prefixSize = this.#getPrefixSize()
    const testLevelsMetadataTags = this.#getTestLevelsLookup()

    let i = 0
    let eventStart = 0
    let currentType = 'span'

    while (i < trace.length) {
      let encodingEvent = false
      try {
        for (; i < trace.length; i++) {
          const span = trace[i]
          const type = ALLOWED_CONTENT_TYPES.has(span.type) ? span.type : 'span'
          currentType = type
          const version = span.type === 'test' && span.meta && span.meta.test_session_id ? 2 : ENCODING_VERSION

          if (prefixSize >= INTAKE_MAX_PAYLOAD_SIZE) {
            this.#recordDroppedEvent(
              type,
              prefixSize,
              prefixSize === Infinity
                ? `metadata prefix exceeds ${INTAKE_MAX_PAYLOAD_SIZE} byte intake payload limit`
                : undefined
            )
            continue
          }

          const content = normalizeSpan(truncateSpan(span))
          const bytes = this._traceBytes
          eventStart = bytes.length

          encodingEvent = true
          this._encodeEvent(bytes, type, version, content, testLevelsMetadataTags)
          encodingEvent = false

          const eventEnd = bytes.length
          const eventSize = eventEnd - eventStart

          if (prefixSize + eventEnd > INTAKE_MAX_PAYLOAD_SIZE) {
            if (this._eventCount > 0 && prefixSize + eventSize <= INTAKE_MAX_PAYLOAD_SIZE) {
              // This event fits on its own, just not alongside the already-buffered events.
              // Preserve its encoded bytes, flush the prior events, then place it into the fresh buffer.
              const pendingEvent = Buffer.from(bytes.buffer.subarray(eventStart, eventEnd))
              bytes.length = eventStart
              if (this._stringBytes.buffer !== stringBufferAtStart) {
                this._refreshStringCache()
              }
              flushDurationMs += this.#flush()
              stringBufferAtStart = this._stringBytes.buffer
              prefixSize = this.#getPrefixSize()

              const nextTotalSize = prefixSize + this._traceBytes.length + pendingEvent.length
              if (nextTotalSize <= INTAKE_MAX_PAYLOAD_SIZE) {
                this._traceBytes.set(pendingEvent)
                this._eventCount++
              } else {
                // The writer did not drain on flush (or metadata grew); refuse to exceed the hard cap.
                this.#recordDroppedEvent(type, nextTotalSize)
                continue
              }
            } else {
              // This single event (plus metadata prefix) exceeds the intake limit on its own.
              bytes.length = eventStart
              this.#recordDroppedEvent(type, prefixSize + eventSize)
              continue
            }
          } else {
            this._eventCount++
          }

          if (
            prefixSize + this._traceBytes.length > INTAKE_SOFT_LIMIT ||
            this._stringBytes.length > INTAKE_SOFT_LIMIT
          ) {
            if (this._stringBytes.buffer !== stringBufferAtStart) {
              this._refreshStringCache()
            }
            log.debug('Buffer went over soft limit, flushing')
            flushDurationMs += this.#flush()
            stringBufferAtStart = this._stringBytes.buffer
            prefixSize = this.#getPrefixSize()
          }
        }
      } catch (error) {
        if (!encodingEvent || error.code !== 'ERR_MSGPACK_CHUNK_OVERFLOW') throw error
        // Rewind the partial event and preserve any previously buffered valid events.
        // Clearing `_stringBytes` first keeps `makePayload` safe even if the string
        // cache itself was the chunk that overflowed; `_traceBytes` holds raw copied bytes.
        this._traceBytes.length = eventStart
        this.#resetStringCache()
        if (this._eventCount > 0) {
          flushDurationMs += this.#flush()
        }
        // Guarantee clean state even if `flush()` did not drain (e.g. stubbed writer).
        this.reset()
        stringBufferAtStart = this._stringBytes.buffer
        prefixSize = this.#getPrefixSize()
        this.#recordDroppedEvent(currentType, 0, error.message)
        i++
      }
    }

    if (this._stringBytes.buffer !== stringBufferAtStart) {
      this._refreshStringCache()
    }

    distributionMetric(
      TELEMETRY_ENDPOINT_PAYLOAD_SERIALIZATION_MS,
      TELEMETRY_TEST_CYCLE_TAGS,
      monotonicNow() - startTime - flushDurationMs
    )
  }

  makePayload () {
    // Encode the payload prefix (version + metadata + events-array header) at flush time,
    // not on the first `encode`. The CI Visibility flow adds metadata across multiple
    // diagnostic channels (`session:start` adds `test_session.name`, the async
    // `library-configuration` callback adds capability tags). Any span finished between
    // those calls would otherwise freeze the prefix with stale metadata.
    const prefixBytes = new MsgpackChunk(PREFIX_CHUNK_INITIAL_SIZE)
    try {
      this._encodePayloadStart(prefixBytes)
    } catch (error) {
      if (error.code === 'ERR_MSGPACK_CHUNK_OVERFLOW') {
        incrementCountMetric(TELEMETRY_ENDPOINT_PAYLOAD_DROPPED, TELEMETRY_DROPPED_LIMIT_TAGS)
      }
      throw error
    }

    const eventsOffset = this._eventsOffset
    const eventsCount = this._eventCount
    prefixBytes.buffer[eventsOffset] = 0xDD
    prefixBytes.buffer[eventsOffset + 1] = eventsCount >> 24
    prefixBytes.buffer[eventsOffset + 2] = eventsCount >> 16
    prefixBytes.buffer[eventsOffset + 3] = eventsCount >> 8
    prefixBytes.buffer[eventsOffset + 4] = eventsCount

    const eventsBytes = this._traceBytes
    const totalSize = prefixBytes.length + eventsBytes.length

    // Metadata can still grow between `encode` and flush (e.g. via `addMetadataTags`
    // or live `tags` updates), so enforce the intake cap again on the assembled buffer
    // before handing it to the writer.
    if (totalSize > INTAKE_MAX_PAYLOAD_SIZE) {
      incrementCountMetric(TELEMETRY_ENDPOINT_PAYLOAD_DROPPED, TELEMETRY_DROPPED_LIMIT_TAGS)
      throw new OverflowError(totalSize, INTAKE_MAX_PAYLOAD_SIZE)
    }

    distributionMetric(TELEMETRY_ENDPOINT_PAYLOAD_EVENTS_COUNT, TELEMETRY_TEST_CYCLE_TAGS, eventsCount)

    const buffer = Buffer.allocUnsafe(totalSize)
    prefixBytes.buffer.copy(buffer, 0, 0, prefixBytes.length)
    eventsBytes.buffer.copy(buffer, prefixBytes.length, 0, eventsBytes.length)

    this.reset()

    return buffer
  }

  _encodePayloadStart (bytes) {
    // Encodes the payload up to (and including) the `events` array prefix. The 5 reserved
    // bytes for the array length are patched in `makePayload`.
    const payload = {
      version: ENCODING_VERSION,
      metadata: {
        '*': {
          language: 'javascript',
          library_version: ddTraceVersion,
          ...this.wildcardMetadataTags,
        },
        ...this.metadataTags,
      },
      events: [],
    }

    if (this.tags.env) {
      payload.metadata['*'].env = this.tags.env
    }
    const runtimeId = this.tags['runtime-id']
    if (runtimeId) {
      payload.metadata['*']['runtime-id'] = runtimeId
    }

    bytes.writeMapPrefix(Object.keys(payload).length)
    this._encodeString(bytes, 'version')
    bytes.writeNumber(payload.version)
    this._encodeString(bytes, 'metadata')
    const metadataKeys = Object.keys(payload.metadata)
    bytes.writeMapPrefix(metadataKeys.length)
    for (const metadataKey of metadataKeys) {
      this._encodeString(bytes, metadataKey)
      this._encodeMap(bytes, payload.metadata[metadataKey])
    }
    this._encodeString(bytes, 'events')
    this._eventsOffset = bytes.length
    bytes.reserve(5)
  }

  reset () {
    this._reset()
    this._eventCount = 0
  }
}

module.exports = {
  AgentlessCiVisibilityEncoder,
  INTAKE_MAX_PAYLOAD_SIZE,
  INTAKE_SOFT_LIMIT,
}
