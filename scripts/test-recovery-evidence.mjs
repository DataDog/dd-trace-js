/* eslint-disable no-console */

import { deflateRawSync, inflateRawSync } from 'node:zlib'

export const RECOVERY_CHECK_SUFFIX = ' / Test recoveries / Record'
export const RECOVERY_ANNOTATION_COUNT = 10

// The Actions runner forwards at most ten notices per step, each limited to 4096 characters.
const MESSAGE_PREFIX = 'dd-trace-recoveries-v1:'
const CHUNK_SIZE = 4096 - MESSAGE_PREFIX.length - '10/10:'.length
const MAX_DECODED_BYTES = 1024 * 1024

/**
 * @typedef {{
 *   jobId: number,
 *   retryJobId: number,
 *   attempt: number,
 *   file: string,
 *   suite: string,
 *   name: string,
 * }} RecoveredTest
 * @typedef {{ runId: number, attempt: number, recoveries: RecoveredTest[] }} RecoveryEvidence
 */

/**
 * @param {RecoveryEvidence} evidence
 */
export function encodeRecoveries (evidence) {
  const json = JSON.stringify(evidence)
  if (Buffer.byteLength(json) > MAX_DECODED_BYTES) {
    return
  }
  const encoded = deflateRawSync(json).toString('base64url')
  const count = Math.ceil(encoded.length / CHUNK_SIZE)
  if (count > RECOVERY_ANNOTATION_COUNT) {
    return
  }

  const messages = []
  for (let index = 0; index < count; index++) {
    const chunk = encoded.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE)
    messages.push(`${MESSAGE_PREFIX}${index + 1}/${count}:${chunk}`)
  }
  return messages
}

/**
 * @param {Array<{ message: string }>} annotations
 * @returns {RecoveryEvidence | undefined}
 */
export function decodeRecoveries (annotations) {
  const chunks = new Map()
  let count
  for (const annotation of annotations) {
    const message = annotation?.message
    if (typeof message !== 'string' || !message.startsWith(MESSAGE_PREFIX)) {
      continue
    }
    const match = /^(\d{1,2})\/(\d{1,2}):([A-Za-z0-9_-]+)$/.exec(message.slice(MESSAGE_PREFIX.length))
    if (!match || match[3].length > CHUNK_SIZE) {
      return
    }
    const index = Number(match[1])
    const total = Number(match[2])
    if (total > RECOVERY_ANNOTATION_COUNT || index < 1 || index > total ||
        (count !== undefined && count !== total) || chunks.has(index)) {
      return
    }
    count = total
    chunks.set(index, match[3])
  }
  if (count === undefined || chunks.size !== count) {
    return
  }

  let encoded = ''
  for (let index = 1; index <= count; index++) {
    encoded += chunks.get(index)
  }
  try {
    const decoded = inflateRawSync(Buffer.from(encoded, 'base64url'), { maxOutputLength: MAX_DECODED_BYTES })
    const evidence = JSON.parse(decoded.toString('utf8'))
    if (Number.isSafeInteger(evidence?.runId) && Number.isSafeInteger(evidence?.attempt) &&
        Array.isArray(evidence.recoveries) && evidence.recoveries.every(test => (
      Number.isSafeInteger(test?.jobId) && Number.isSafeInteger(test?.retryJobId) &&
      Number.isSafeInteger(test?.attempt) &&
      typeof test.file === 'string' && typeof test.suite === 'string' && typeof test.name === 'string'
    ))) {
      return evidence
    }
  } catch (error) {
    console.warn('Could not decode test recoveries (%s).', error.code ?? error.name)
  }
}
