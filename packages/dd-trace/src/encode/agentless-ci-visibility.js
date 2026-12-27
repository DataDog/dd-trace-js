'use strict'
const { version: ddTraceVersion } = require('../../../../package.json')
const {
  ITR_CORRELATION_ID,
  TEST_COMMAND,
  TEST_LEVELS_METADATA,
  TEST_SESSION_NAME,
} = require('../../src/plugins/util/test')
const { GIT_COMMIT_SHA, GIT_REPOSITORY_URL } = require('../../src/plugins/util/tags')
const id = require('../../src/id')
const {
  distributionMetric,
  monotonicNow,
  TELEMETRY_ENDPOINT_PAYLOAD_SERIALIZATION_MS,
  TELEMETRY_ENDPOINT_PAYLOAD_EVENTS_COUNT,
} = require('../ci-visibility/telemetry')
const { MsgpackChunk, MAX_SIZE, OverflowError } = require('../msgpack')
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

const INTAKE_SOFT_LIMIT = 2 * 1024 * 1024 // 2MB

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

/**
 * Clamps invalid span durations to 0 because the test-cycle intake schema
 * rejects negative durations and drops the entire payload.
 *
 * @param {number} duration
 */
function clampDuration (duration) {
  return Number.isFinite(duration) && duration > 0 ? duration : 0
}

const MAX_TRACKED_SESSION_METADATA = 256

function isCompleteTestLevelsMetadata (tags) {
  return Boolean(
    tags && (
      TEST_COMMAND in tags ||
      TEST_SESSION_NAME in tags ||
      GIT_REPOSITORY_URL in tags ||
      GIT_COMMIT_SHA in tags
    )
  )
}

function normalizeMetadataEntries (target, rawTags) {
  if (target === TEST_LEVELS_METADATA) {
    const cleaned = truncateTestLevelMetadataTags(rawTags)
    return cleaned ? { cleaned, clearedKeys: [] } : null
  }
  if (!rawTags || typeof rawTags !== 'object') return null
  const cleaned = {}
  const clearedKeys = []
  for (const key of Object.keys(rawTags)) {
    const value = rawTags[key]
    if (value === undefined) {
      clearedKeys.push(key)
    } else {
      cleaned[key] = value
    }
  }
  return { cleaned, clearedKeys }
}

function mergeTargetMetadata (target, existing, cleaned, clearedKeys) {
  if (
    target === TEST_LEVELS_METADATA &&
    isCompleteTestLevelsMetadata(cleaned) &&
    isCompleteTestLevelsMetadata(existing)
  ) {
    return { ...cleaned }
  }
  const merged = existing ? { ...existing } : {}
  for (const key of clearedKeys) {
    delete merged[key]
  }
  for (const key of Object.keys(cleaned)) {
    merged[key] = cleaned[key]
  }
  return merged
}

function mapsEqual (a, b) {
  const keysA = a ? Object.keys(a) : []
  const keysB = b ? Object.keys(b) : []
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]
    if (!(key in b) || a[key] !== b[key]) return false
  }
  return true
}

function hasTargetMetadataConflict (target, existing, next, prevClearedKeys, incoming, incomingClearedKeys) {
  if (!existing) {
    if (prevClearedKeys && prevClearedKeys.size > 0) {
      for (const key of Object.keys(incoming)) {
        if (prevClearedKeys.has(key)) return true
      }
    }
    return false
  }
  if (
    target === TEST_LEVELS_METADATA &&
    isCompleteTestLevelsMetadata(incoming) &&
    isCompleteTestLevelsMetadata(existing)
  ) {
    return !mapsEqual(existing, next)
  }
  for (const key of Object.keys(existing)) {
    if (!(key in next) || next[key] !== existing[key]) {
      return true
    }
  }
  if (prevClearedKeys && prevClearedKeys.size > 0) {
    for (const key of Object.keys(incoming)) {
      if (prevClearedKeys.has(key)) return true
    }
  }
  for (const key of incomingClearedKeys) {
    if (key in existing) return true
  }
  return false
}

class AgentlessCiVisibilityEncoder extends AgentEncoder {
  #writer
  #cachedTestLevelsSource
  #cachedTestLevelsLookup
  #globalMetadataTags = {}
  #globalClearedMetadataKeys = new Map()
  #clearedMetadataKeys = new Map()
  #sessionMetadata = new Map()
  #activeSessionId
  #sessionMetadataApplied = false
  #hasBufferedUnregisteredTestEvent = false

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

  #flushIfBuffered () {
    if (this._eventCount > 0 && typeof this.#writer?.flush === 'function') {
      this.#writer.flush()
    }
  }

  #updateClearedKeys (clearedMap, target, cleaned, clearedKeys) {
    let targetCleared = clearedMap.get(target)
    if (clearedKeys.length > 0) {
      if (!targetCleared) {
        targetCleared = new Set()
        clearedMap.set(target, targetCleared)
      }
      for (const key of clearedKeys) {
        targetCleared.add(key)
      }
    }
    if (targetCleared) {
      for (const key of Object.keys(cleaned)) {
        targetCleared.delete(key)
      }
      if (targetCleared.size === 0) {
        clearedMap.delete(target)
      }
    }
  }

  #traceHasTestEvent (trace) {
    if (!Array.isArray(trace)) return false
    for (let i = 0; i < trace.length; i++) {
      if (trace[i] && ALLOWED_CONTENT_TYPES.has(trace[i].type)) return true
    }
    return false
  }

  #getTraceSessionId (trace) {
    if (!Array.isArray(trace)) return
    for (let i = 0; i < trace.length; i++) {
      const span = trace[i]
      if (!span || !ALLOWED_CONTENT_TYPES.has(span.type)) continue
      if (span.type === 'test') {
        const sid = span.meta?.test_session_id
        if (sid !== undefined && sid !== null) return String(sid)
      } else if (span.trace_id !== undefined && span.trace_id !== null) {
        return typeof span.trace_id.toString === 'function'
          ? span.trace_id.toString(10)
          : String(span.trace_id)
      }
    }
  }

  #traceContainsSessionEnd (trace) {
    if (!Array.isArray(trace)) return false
    for (let i = 0; i < trace.length; i++) {
      if (trace[i]?.type === 'test_session_end') return true
    }
    return false
  }

  #sessionDiffersFromActive (sessionEntry) {
    const targets = new Set([
      ...Object.keys(this.metadataTags),
      ...Object.keys(this.#globalMetadataTags),
      ...Object.keys(sessionEntry.targets),
    ])
    for (const target of targets) {
      const desired = target in sessionEntry.targets
        ? sessionEntry.targets[target]
        : this.#globalMetadataTags[target]
      if (!mapsEqual(this.metadataTags[target], desired)) {
        return true
      }
    }
    return false
  }

  #applySessionEntry (sessionEntry, sessionId) {
    const targets = new Set([
      ...Object.keys(this.metadataTags),
      ...Object.keys(this.#globalMetadataTags),
      ...Object.keys(sessionEntry.targets),
    ])
    for (const target of targets) {
      if (target in sessionEntry.targets) {
        this.metadataTags[target] = { ...sessionEntry.targets[target] }
        const targetCleared = sessionEntry.cleared.get(target)
        if (targetCleared && targetCleared.size > 0) {
          this.#clearedMetadataKeys.set(target, new Set(targetCleared))
        } else {
          this.#clearedMetadataKeys.delete(target)
        }
      } else {
        if (target in this.#globalMetadataTags) {
          this.metadataTags[target] = { ...this.#globalMetadataTags[target] }
        } else {
          delete this.metadataTags[target]
        }
        const globalCleared = this.#globalClearedMetadataKeys.get(target)
        if (globalCleared && globalCleared.size > 0) {
          this.#clearedMetadataKeys.set(target, new Set(globalCleared))
        } else {
          this.#clearedMetadataKeys.delete(target)
        }
      }
    }
    this.#activeSessionId = sessionId
    this.#sessionMetadataApplied = true
  }

  #globalDiffersFromActive () {
    const targets = new Set([
      ...Object.keys(this.metadataTags),
      ...Object.keys(this.#globalMetadataTags),
    ])
    for (const target of targets) {
      if (!mapsEqual(this.metadataTags[target], this.#globalMetadataTags[target])) {
        return true
      }
    }
    return false
  }

  #applyGlobalMetadata () {
    const targets = new Set([
      ...Object.keys(this.metadataTags),
      ...Object.keys(this.#globalMetadataTags),
      ...this.#clearedMetadataKeys.keys(),
      ...this.#globalClearedMetadataKeys.keys(),
    ])
    for (const target of targets) {
      if (target === '*') continue
      if (target in this.#globalMetadataTags) {
        this.metadataTags[target] = { ...this.#globalMetadataTags[target] }
      } else {
        delete this.metadataTags[target]
      }
      const globalCleared = this.#globalClearedMetadataKeys.get(target)
      if (globalCleared && globalCleared.size > 0) {
        this.#clearedMetadataKeys.set(target, new Set(globalCleared))
      } else {
        this.#clearedMetadataKeys.delete(target)
      }
    }
    this.#activeSessionId = undefined
    this.#sessionMetadataApplied = false
  }

  encode (trace) {
    const hasTestEvent = this.#traceHasTestEvent(trace)
    const sessionId = hasTestEvent ? this.#getTraceSessionId(trace) : undefined
    if (sessionId !== undefined && this.#sessionMetadata.has(sessionId)) {
      const sessionEntry = this.#sessionMetadata.get(sessionId)
      const metadataChanged = this.#sessionDiffersFromActive(sessionEntry)
      if (metadataChanged) {
        this.#flushIfBuffered()
      }
      if (this.#activeSessionId !== sessionId || metadataChanged) {
        this.#applySessionEntry(sessionEntry, sessionId)
      }
    } else if (hasTestEvent) {
      if (this.#sessionMetadataApplied) {
        const metadataChanged = this.#globalDiffersFromActive()
        if (metadataChanged) {
          this.#flushIfBuffered()
        }
        this.#applyGlobalMetadata()
      }
      this.#hasBufferedUnregisteredTestEvent = true
    }
    const result = super.encode(trace)
    if (sessionId !== undefined && this.#traceContainsSessionEnd(trace)) {
      this.#sessionMetadata.delete(sessionId)
      if (this.#activeSessionId === sessionId) {
        this.#activeSessionId = undefined
      }
    }
    return result
  }

  addMetadataTags (tags, sessionId) {
    if (!tags || typeof tags !== 'object') return

    const normalizedWildcard = tags['*'] ? normalizeMetadataEntries('*', tags['*']) : null
    /** @type {Array<{ target: string, cleaned: Record<string, unknown>, clearedKeys: string[] }>} */
    const normalizedTargets = []
    for (const target of Object.keys(tags)) {
      if (target === '*' || !tags[target] || !isAllowedMetadataTarget(target)) continue
      const normalized = normalizeMetadataEntries(target, tags[target])
      if (!normalized) continue
      normalizedTargets.push({ target, ...normalized })
    }

    if (sessionId !== undefined && sessionId !== null && sessionId !== '') {
      const sessionKey = String(sessionId)
      let sessionEntry = this.#sessionMetadata.get(sessionKey)
      if (!sessionEntry) {
        if (this.#sessionMetadata.size >= MAX_TRACKED_SESSION_METADATA) {
          const oldestKey = this.#sessionMetadata.keys().next().value
          if (oldestKey !== undefined) this.#sessionMetadata.delete(oldestKey)
        }
        sessionEntry = { targets: {}, cleared: new Map() }
        this.#sessionMetadata.set(sessionKey, sessionEntry)
      }

      for (const { target, cleaned, clearedKeys } of normalizedTargets) {
        sessionEntry.targets[target] = mergeTargetMetadata(
          target,
          sessionEntry.targets[target],
          cleaned,
          clearedKeys
        )
        this.#updateClearedKeys(sessionEntry.cleared, target, cleaned, clearedKeys)
      }

      if (normalizedWildcard) {
        const nextWildcard = mergeTargetMetadata(
          '*',
          this.wildcardMetadataTags,
          normalizedWildcard.cleaned,
          normalizedWildcard.clearedKeys
        )
        if (hasTargetMetadataConflict(
          '*',
          this.wildcardMetadataTags,
          nextWildcard,
          this.#clearedMetadataKeys.get('*'),
          normalizedWildcard.cleaned,
          normalizedWildcard.clearedKeys
        )) {
          this.#flushIfBuffered()
        }
        this.wildcardMetadataTags = nextWildcard
        this.#updateClearedKeys(
          this.#clearedMetadataKeys,
          '*',
          normalizedWildcard.cleaned,
          normalizedWildcard.clearedKeys
        )
      }

      if (
        this._eventCount === 0 ||
        this.#activeSessionId === sessionKey ||
        (!this.#hasBufferedUnregisteredTestEvent && !this.#sessionMetadataApplied)
      ) {
        let conflicts = false
        const targetsToCheck = this.#activeSessionId === sessionKey
          ? normalizedTargets
          : Object.keys(sessionEntry.targets).map(target => {
            const incoming = normalizedTargets.find(entry => entry.target === target)
            return incoming || { target, cleaned: sessionEntry.targets[target], clearedKeys: [] }
          })
        for (const { target, cleaned, clearedKeys } of targetsToCheck) {
          const existing = this.metadataTags[target]
          const next = sessionEntry.targets[target]
          if (hasTargetMetadataConflict(
            target,
            existing,
            next,
            this.#clearedMetadataKeys.get(target),
            cleaned,
            clearedKeys
          )) {
            conflicts = true
            break
          }
        }
        if (conflicts) {
          this.#flushIfBuffered()
        }
        this.#applySessionEntry(sessionEntry, sessionKey)
      }
      return
    }

    let hasConflict = false
    let nextWildcard
    if (normalizedWildcard) {
      nextWildcard = mergeTargetMetadata(
        '*',
        this.wildcardMetadataTags,
        normalizedWildcard.cleaned,
        normalizedWildcard.clearedKeys
      )
      if (hasTargetMetadataConflict(
        '*',
        this.wildcardMetadataTags,
        nextWildcard,
        this.#clearedMetadataKeys.get('*'),
        normalizedWildcard.cleaned,
        normalizedWildcard.clearedKeys
      )) {
        hasConflict = true
      }
    }

    /**
     * @type {Array<{
     *   target: string,
     *   next: Record<string, unknown>,
     *   cleaned: Record<string, unknown>,
     *   clearedKeys: string[],
     * }>}
     */
    const plannedTargets = []
    for (const { target, cleaned, clearedKeys } of normalizedTargets) {
      const existingActive = this.metadataTags[target]
      const existingGlobal = this.#sessionMetadataApplied
        ? this.#globalMetadataTags[target]
        : (this.#globalMetadataTags[target] ?? existingActive)
      const next = mergeTargetMetadata(target, existingGlobal, cleaned, clearedKeys)
      if (!hasConflict && hasTargetMetadataConflict(
        target,
        existingActive,
        next,
        this.#clearedMetadataKeys.get(target),
        cleaned,
        clearedKeys
      )) {
        hasConflict = true
      }
      plannedTargets.push({ target, next, cleaned, clearedKeys })
    }

    if (hasConflict) {
      this.#flushIfBuffered()
    }

    if (normalizedWildcard && nextWildcard) {
      this.wildcardMetadataTags = nextWildcard
      this.#updateClearedKeys(
        this.#clearedMetadataKeys,
        '*',
        normalizedWildcard.cleaned,
        normalizedWildcard.clearedKeys
      )
    }

    for (const { target, next, cleaned, clearedKeys } of plannedTargets) {
      this.#globalMetadataTags[target] = { ...next }
      this.#updateClearedKeys(this.#globalClearedMetadataKeys, target, cleaned, clearedKeys)
      this.metadataTags[target] = next
      const globalCleared = this.#globalClearedMetadataKeys.get(target)
      if (globalCleared && globalCleared.size > 0) {
        this.#clearedMetadataKeys.set(target, new Set(globalCleared))
      } else {
        this.#clearedMetadataKeys.delete(target)
      }
    }

    if (plannedTargets.length > 0) {
      this.#activeSessionId = undefined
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
    bytes.writeNumber(clampDuration(content.duration))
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
    bytes.writeNumber(clampDuration(content.duration))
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
    bytes.writeNumber(clampDuration(content.duration))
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
    bytes.writeNumber(clampDuration(content.duration))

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

  _encode (bytes, trace) {
    const startTime = monotonicNow()
    const stringBufferAtStart = this._stringBytes.buffer
    const testLevelsSource = this.metadataTags[TEST_LEVELS_METADATA]
    if (testLevelsSource !== this.#cachedTestLevelsSource) {
      this.#cachedTestLevelsSource = testLevelsSource
      this.#cachedTestLevelsLookup = testLevelsSource
        ? new Map(Object.entries(testLevelsSource))
        : undefined
    }
    const testLevelsMetadataTags = this.#cachedTestLevelsLookup

    this._eventCount += trace.length

    for (let i = 0; i < trace.length; i++) {
      const span = trace[i]
      const type = ALLOWED_CONTENT_TYPES.has(span.type) ? span.type : 'span'
      const version = span.type === 'test' && span.meta && span.meta.test_session_id ? 2 : ENCODING_VERSION
      const content = normalizeSpan(truncateSpan(span))
      this._encodeEvent(bytes, type, version, content, testLevelsMetadataTags)
    }

    if (this._stringBytes.buffer !== stringBufferAtStart) {
      this._refreshStringCache()
    }

    distributionMetric(
      TELEMETRY_ENDPOINT_PAYLOAD_SERIALIZATION_MS,
      { endpoint: 'test_cycle' },
      monotonicNow() - startTime
    )
  }

  makePayload () {
    distributionMetric(TELEMETRY_ENDPOINT_PAYLOAD_EVENTS_COUNT, { endpoint: 'test_cycle' }, this._eventCount)

    // Encode the payload prefix (version + metadata + events-array header) at flush time,
    // not on the first `_encode`. The CI Visibility flow adds metadata across multiple
    // diagnostic channels (`session:start` adds `test_session.name`, the async
    // `library-configuration` callback adds capability tags). Any span finished between
    // those calls would otherwise freeze the prefix with stale metadata.
    const prefixBytes = new MsgpackChunk(PREFIX_CHUNK_INITIAL_SIZE)
    this._encodePayloadStart(prefixBytes)

    const eventsOffset = this._eventsOffset
    const eventsCount = this._eventCount
    prefixBytes.buffer[eventsOffset] = 0xDD
    prefixBytes.buffer[eventsOffset + 1] = eventsCount >> 24
    prefixBytes.buffer[eventsOffset + 2] = eventsCount >> 16
    prefixBytes.buffer[eventsOffset + 3] = eventsCount >> 8
    prefixBytes.buffer[eventsOffset + 4] = eventsCount

    const eventsBytes = this._traceBytes
    const totalSize = prefixBytes.length + eventsBytes.length

    // The metadata prefix (built here, not during `encode`) and the events are
    // capped independently, so both can stay under the cap while the assembled
    // payload crosses it. An oversized metadata tag also overflows the prefix
    // chunk itself inside `_encodePayloadStart` above; either way the tagged
    // error propagates to the writer's flush-time catch to drop the payload.
    if (totalSize > MAX_SIZE) {
      throw new OverflowError(totalSize)
    }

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
    this.#hasBufferedUnregisteredTestEvent = false
  }
}

module.exports = { AgentlessCiVisibilityEncoder }
