'use strict'

const { hostname: getHostname } = require('os')
const { stringify } = require('querystring')

const { version } = require('../../../../../package.json')
const request = require('../../exporters/common/request')
const { DEBUGGER_DIAGNOSTICS_V1, DEBUGGER_INPUT_V2, MAX_MESSAGE_LENGTH } = require('../constants')
const { DROPPED_REASON, INCOMPLETE_REASON } = require('../guardrail-metrics')
const log = require('./log')
const JSONBuffer = require('./json-buffer')
const config = require('./config')
const guardrailMetrics = require('./guardrail-metrics')
const getRequestOptions = require('./request-options')
const { pruneSnapshot } = require('./snapshot-pruner')
const buildTags = require('./tags')

module.exports = send

// The backend caps a single debugger event at 1 MiB, but measures the CBOR-encoded event *after* the
// intake has enriched it with host tags, `ddtags` and other metadata we cannot size from here. Leave
// the same 4 KiB of headroom as dd-trace-go: crossing the backend cap is worse than pruning, since
// its truncation destroys the log message before it drops the snapshot.
const BACKEND_ENRICHMENT_HEADROOM_BYTES = 4 * 1024
const MAX_LOG_PAYLOAD_SIZE_BYTES = 1024 * 1024 - BACKEND_ENRICHMENT_HEADROOM_BYTES

const ddsource = 'dd_debugger'
const hostname = getHostname()
const service = config.service

const ddtags = buildTags(config, hostname, version, log)

let path
setInputPath(config.inputPath)

const jsonBuffer = new JSONBuffer({
  size: config.maxTotalPayloadSize,
  maxQueueBytes: config.queueMaxBytes,
  timeout: config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_UPLOAD_INTERVAL_SECONDS * 1000,
  onFlush,
})

send.drain = jsonBuffer.drain.bind(jsonBuffer)

/**
 * Queue a probe result for upload.
 *
 * @param {string} message - The evaluated log message
 * @param {object} logger - The logger metadata
 * @param {object | undefined} dd - The trace and span ids of the active trace, if any
 * @param {object} snapshot - The snapshot payload
 * @param {string | undefined} processTags - The serialized process tags, if enabled
 * @param {number} eventType - The guardrail event type, one of `EVENT_TYPE`
 * @param {number} incompleteReasons - Bitmask of `INCOMPLETE_REASON` flags enforced while capturing the snapshot
 */
function send (message, logger, dd, snapshot, processTags, eventType, incompleteReasons) {
  if (message?.length > MAX_MESSAGE_LENGTH) {
    message = message.slice(0, MAX_MESSAGE_LENGTH) + '…'
    incompleteReasons |= INCOMPLETE_REASON.STRING_LENGTH
  }

  const payload = {
    ddsource,
    hostname,
    service,
    timestamp: snapshot.timestamp,
    message,
    logger,
    dd,
    process_tags: processTags,
    debugger: { snapshot },
  }

  let json = JSON.stringify(payload)
  let size = Buffer.byteLength(json)

  if (size > MAX_LOG_PAYLOAD_SIZE_BYTES) {
    incompleteReasons |= INCOMPLETE_REASON.PAYLOAD_TOO_LARGE
    let pruned
    try {
      pruned = pruneSnapshot(json, size, MAX_LOG_PAYLOAD_SIZE_BYTES)
    } catch (err) {
      log.error('[debugger:devtools_client] Error pruning snapshot', err)
    }

    if (pruned) {
      json = pruned
    } else if (snapshot.captures !== undefined) {
      // Fallback if pruning fails
      const line = Object.keys(snapshot.captures.lines)[0]
      snapshot.captures.lines[line] = { pruned: true }
      json = JSON.stringify(payload)
    }
    size = Buffer.byteLength(json)

    if (size > MAX_LOG_PAYLOAD_SIZE_BYTES) {
      // Trimming is best-effort: the pruner can only replace leaf nodes deep inside the snapshot and the fallback only
      // drops captures, so a payload whose bytes sit elsewhere - a very deep stack, say - can stay over the cap. There
      // is nothing to gain from sending it: the intake truncates the log message, then throws the snapshot away, and
      // drops the event anyway if that still doesn't fit.
      log.debug(
        '[debugger:devtools_client] Dropping probe result for probe %s: payload is too large (%d bytes)',
        snapshot.probe.id,
        size
      )
      guardrailMetrics.eventDropped(DROPPED_REASON.PAYLOAD_TOO_LARGE, eventType)
      return
    }
  }

  if (jsonBuffer.write(json, size)) {
    if (incompleteReasons !== 0) guardrailMetrics.captureIncomplete(incompleteReasons, eventType)
  } else {
    // The upload queue is full, typically because the intake is slow or unreachable. Dropping is the only option that
    // keeps memory bounded without blocking.
    log.debug('[debugger:devtools_client] Dropping probe result for probe %s: upload queue is full', snapshot.probe.id)
    guardrailMetrics.eventDropped(DROPPED_REASON.QUEUE_FULL, eventType)
  }
}

/**
 * @param {string} payload - The payload to send
 * @param {() => void} done - Releases the payload from the upload queue
 */
function onFlush (payload, done) {
  log.debug('[debugger:devtools_client] Flushing probe payload buffer')

  const sentInputPath = config.inputPath
  request(payload, buildRequestOptions(), (err, res, statusCode) => {
    if (handleV2FallbackIfNeeded(sentInputPath, statusCode, payload, done)) return
    done()
    if (err) log.error('[debugger:devtools_client] Error sending probe payload', err)
  })
}

/**
 * @param {string} sentInputPath - The debugger input path the payload was sent to
 * @param {number | undefined} statusCode - The status code of the response, if one was received
 * @param {string} payload - The payload to send
 * @param {() => void} done - Releases the payload from the upload queue
 */
function handleV2FallbackIfNeeded (sentInputPath, statusCode, payload, done) {
  if (statusCode !== 404 || sentInputPath !== DEBUGGER_INPUT_V2) {
    return false
  }

  // Several payloads can be in flight to v2 when the first 404 arrives. Switch endpoints once, but resend each of them.
  if (config.inputPath === DEBUGGER_INPUT_V2) {
    log.warn('[debugger:devtools_client] Received 404 from %s, falling back to %s',
      DEBUGGER_INPUT_V2,
      DEBUGGER_DIAGNOSTICS_V1)

    setInputPath(DEBUGGER_DIAGNOSTICS_V1)
  }

  request(payload, buildRequestOptions(), (err) => {
    done()
    if (err) {
      log.error('[debugger:devtools_client] Error sending probe payload after fallback to %s',
        DEBUGGER_DIAGNOSTICS_V1,
        err)
    }
  })

  return true
}

function buildRequestOptions () {
  return getRequestOptions(config, path, { 'Content-Type': 'application/json; charset=utf-8' })
}

/**
 * @param {string} newPath - The new debugger input path
 */
function setInputPath (newPath) {
  config.inputPath = newPath
  path = `${newPath}?${stringify({ ddtags })}`
}
