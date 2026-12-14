'use strict'

// Ported from datadog-lambda-js e9cf0369; processing and transport remain core-owned.

const log = require('../../../dd-trace/src/log')

/**
 * @param {import('../../../dd-trace/src/tracer')} tracer Core tracer.
 * @param {Record<string, string>|null|undefined} headers Message carrier.
 * @param {string} type Source messaging technology.
 * @param {string|undefined} source Source ARN, or EventBridge detail-type.
 */
function setConsumeCheckpoint (tracer, headers, type, source) {
  if (!source) {
    log.debug('DSM: No ARN provided, skipping setConsumeCheckpoint')
    return
  }
  try {
    tracer.dataStreamsCheckpointer.setConsumeCheckpoint(type, source, headers, false)
  } catch (error) {
    if (error instanceof Object || error instanceof Error) {
      log.debug('DSM: Failed to set consume checkpoint for %s %s: %s', type, source, error)
    }
  }
}

/**
 * Checkpoint every delivered record while retaining only the first record's trace carrier.
 * A failed checkpoint must not suppress later records or the first record's trace extraction.
 *
 * @param {Record<string, unknown>} event Lambda event.
 * @param {import('../../../dd-trace/src/tracer')} tracer Core tracer.
 * @param {boolean|undefined} enabled Lambda DSM gate.
 * @param {'sns'|'sqs'|'kinesis'} type Source messaging technology.
 * @param {(record: Record<string, unknown>|undefined) => Record<string, string>|null} getHeaders Carrier parser.
 * @returns {Record<string, string>|null}
 */
function checkpointRecords (event, tracer, enabled, type, getHeaders) {
  let firstRecordHeaders = null
  if (enabled) {
    for (let i = 0; i < (event?.Records || []).length; i++) {
      const record = event.Records[i]
      try {
        const headers = getHeaders(record)
        if (i === 0) firstRecordHeaders = headers
        const source = type === 'sns' ? record.Sns?.TopicArn : record.eventSourceARN
        setConsumeCheckpoint(tracer, headers, type, source)
      } catch (error) {
        if (error instanceof Error) log.debug('Unable to set DSM checkpoint for %s event: %s', type, error)
      }
    }
  }
  return firstRecordHeaders
}

module.exports = { checkpointRecords, setConsumeCheckpoint }
