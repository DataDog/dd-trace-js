'use strict'

const { EVP_EVENT_SIZE_LIMIT, EVP_PAYLOAD_SIZE_LIMIT } = require('../constants/constants')
const { validateContextSnapshot } = require('./flag-evaluation-context')
const { prefixedTargetingKeyDigest, normalizeTargetingKey, protectedErrorCode } = require('./flag-evaluation-pii')
const { recordDegraded, recordDropped, recordPayloadSplit } = require('./flag-evaluation-telemetry')

/** @typedef {import('./flag-evaluation-aggregation').AggregationEntry} AggregationEntry */
/** @typedef {import('./flag-evaluation-context').ContextSnapshot} ContextSnapshot */
/**
 * @typedef {object} FlagEvaluationBatchContext
 * @property {string} service
 * @property {string} [env]
 * @property {string} [version]
 */
/**
 * @typedef {object} FlagEvaluationRow
 * @property {number} timestamp
 * @property {{ key: string }} flag
 * @property {number} first_evaluation
 * @property {number} last_evaluation
 * @property {number} evaluation_count
 * @property {boolean} [runtime_default_used]
 * @property {string} [targeting_key]
 * @property {{ evaluation: ContextSnapshot }} [context]
 * @property {{ key: string }} [variant]
 * @property {Record<string, string | number | boolean>} [features]
 * @property {{ key: string }} [allocation]
 * @property {{ message: string }} [error]
 */
/** @typedef {{ encoded: string, rows: number, evaluations: number }} EncodedFlagEvaluationPayload */

/**
 * @param {AggregationEntry} entry
 * @param {number} timestamp
 * @param {boolean} degraded
 * @returns {FlagEvaluationRow | undefined}
 */
function makeRow (entry, timestamp, degraded) {
  const flagKey = normalizeTargetingKey(entry.flagKey)
  if (flagKey === undefined || !Number.isSafeInteger(entry.first) || !Number.isSafeInteger(entry.last) ||
    !Number.isSafeInteger(entry.count) || entry.count < 1) return
  /** @type {FlagEvaluationRow} */
  const row = {
    timestamp,
    flag: { key: flagKey },
    first_evaluation: entry.first,
    last_evaluation: entry.last,
    evaluation_count: entry.count,
  }
  if (entry.runtimeDefault === true) row.runtime_default_used = true
  const variant = normalizeTargetingKey(entry.variant)
  const allocation = normalizeTargetingKey(entry.allocation)
  if (variant) row.variant = { key: variant }
  if (allocation) row.allocation = { key: allocation }
  if (entry.features !== undefined) row.features = entry.features
  const error = protectedErrorCode(entry.error)
  if (error !== undefined) row.error = { message: error }
  if (!degraded) {
    const targetingKey = entry.consent === true
      ? normalizeTargetingKey(entry.rawTargetingKey)
      : prefixedTargetingKeyDigest(entry.rawTargetingKey)
    if (targetingKey !== undefined) row.targeting_key = targetingKey
    const attrs = entry.consent === true ? validateContextSnapshot(entry.attrs) : undefined
    if (attrs !== undefined) row.context = { evaluation: attrs }
  }
  return row
}

/**
 * Advance serialization only when the transport has room for another complete envelope.
 * Takes ownership of the detached aggregate maps and clears them when iteration starts.
 *
 * @param {Map<string, AggregationEntry>} full
 * @param {Map<string, AggregationEntry>} degraded
 * @param {FlagEvaluationBatchContext} context
 * @param {number} timestamp
 * @param {(count: number) => void} [onConsumed] - Transfer observation ownership on encoding or discard
 * @yields {EncodedFlagEvaluationPayload} One envelope bounded by the existing EVP payload limit.
 */
function * iterateFlagEvaluationPayloads (full, degraded, context, timestamp, onConsumed) {
  const prefix = '{"context":' + JSON.stringify(context) + ',"flagEvaluations":['
  const suffix = ']}'
  /** @type {string[]} */
  let encodedRows = []
  let evaluations = 0
  let payloadCount = 0
  const framingBytes = Buffer.byteLength(prefix) + Buffer.byteLength(suffix)
  let size = framingBytes

  const close = () => {
    const payload = { encoded: prefix + encodedRows.join(',') + suffix, rows: encodedRows.length, evaluations }
    if (payloadCount > 0) recordPayloadSplit()
    payloadCount++
    evaluations = 0
    encodedRows = []
    size = framingBytes
    return payload
  }

  /**
   * @param {string} reason
   * @param {number} count
   */
  const drop = (reason, count) => {
    onConsumed?.(count)
    recordDropped(reason, count)
  }

  /** @type {Array<[AggregationEntry, boolean]>} */
  const entries = []
  for (const entry of full.values()) entries.push([entry, false])
  for (const entry of degraded.values()) entries.push([entry, true])

  // Lookup keys are no longer needed after aggregation. Pop entries in their original
  // order so a paused flush does not retain entries that have already been encoded.
  full.clear()
  degraded.clear()
  entries.reverse()
  while (entries.length > 0) {
    const [entry, aggregateDegraded] = /** @type {[AggregationEntry, boolean]} */ (entries.pop())
    const row = makeRow(entry, timestamp, aggregateDegraded)
    if (row === undefined) {
      drop('serialization_error', entry.count)
      continue
    }
    let serializedRow = row
    let encoded
    try {
      encoded = JSON.stringify(serializedRow)
    } catch {
      drop('serialization_error', serializedRow.evaluation_count)
      continue
    }

    let canDegrade = serializedRow.targeting_key !== undefined || serializedRow.context !== undefined
    const degrade = () => {
      if (!canDegrade) return false
      serializedRow = { ...serializedRow }
      delete serializedRow.targeting_key
      delete serializedRow.context
      encoded = JSON.stringify(serializedRow)
      recordDegraded('payload_limit', serializedRow.evaluation_count)
      canDegrade = false
      return true
    }

    let encodedBytes
    try {
      encodedBytes = Buffer.byteLength(encoded)
      if (encodedBytes > EVP_EVENT_SIZE_LIMIT && degrade()) encodedBytes = undefined
    } catch {
      drop('serialization_error', serializedRow.evaluation_count)
      continue
    }
    encodedBytes ??= Buffer.byteLength(encoded)
    if (encodedBytes > EVP_EVENT_SIZE_LIMIT) {
      drop('payload_limit', serializedRow.evaluation_count)
      continue
    }

    let addition = encodedBytes + Number(encodedRows.length > 0)
    if (size + addition > EVP_PAYLOAD_SIZE_LIMIT && encodedRows.length > 0) {
      yield close()
      addition = encodedBytes
    }
    if (size + addition > EVP_PAYLOAD_SIZE_LIMIT) {
      try {
        if (degrade()) addition = Buffer.byteLength(encoded)
      } catch {
        drop('serialization_error', serializedRow.evaluation_count)
        continue
      }
    }
    if (size + addition > EVP_PAYLOAD_SIZE_LIMIT) {
      drop('payload_limit', serializedRow.evaluation_count)
      continue
    }
    encodedRows.push(encoded)
    onConsumed?.(serializedRow.evaluation_count)
    evaluations += serializedRow.evaluation_count
    size += addition
  }
  if (encodedRows.length > 0) yield close()
}

module.exports = { iterateFlagEvaluationPayloads }
