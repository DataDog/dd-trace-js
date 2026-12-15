'use strict'

const { hostname: getHostname } = require('node:os')
const { stringify } = require('node:querystring')

const { version } = require('../../../../../package.json')
const TTLSet = require('../../../../../vendor/dist/ttl-set')
const request = require('../../exporters/common/request')
const FormData = require('../../exporters/common/form-data')
const { DEBUGGER_DIAGNOSTICS_V1, DIAGNOSTICS_QUEUE_MAX_BYTES } = require('../constants')
const { DROPPED_REASON, EVENT_TYPE } = require('../guardrail-metrics')
const config = require('./config')
const guardrailMetrics = require('./guardrail-metrics')
const JSONBuffer = require('./json-buffer')
const log = require('./log')
const getRequestOptions = require('./request-options')
const buildTags = require('./tags')

module.exports = {
  ackReceived,
  ackInstalled,
  ackEmitting,
  ackError,
  ackBudgetExceeded,
  ackBudgetEmitting,
}

const ddsource = 'dd_debugger'
const service = config.service
const runtimeId = config.runtimeId
const ddtags = buildTags(config, getHostname(), version, log)

const cache = new TTLSet(60 * 60 * 1000) // 1 hour

/**
 * The probes whose budget was last reported as exceeded. Their events don't report `EMITTING`, as that would hide the
 * exceeded budget: only {@link ackBudgetEmitting} does, once the probe emits again.
 *
 * @type {WeakSet<object>}
 */
const budgetExceededProbes = new WeakSet()

// Diagnostics are queued separately from probe results so that large snapshots cannot starve them. Each diagnostic is
// a few hundred bytes, so this bound leaves room for thousands of pending status updates.
const jsonBuffer = new JSONBuffer({
  size: config.maxTotalPayloadSize,
  maxQueueBytes: DIAGNOSTICS_QUEUE_MAX_BYTES,
  timeout: config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_UPLOAD_INTERVAL_SECONDS * 1000,
  onFlush,
})

const STATUSES = {
  RECEIVED: 'RECEIVED',
  INSTALLED: 'INSTALLED',
  EMITTING: 'EMITTING',
  ERROR: 'ERROR',
  BUDGET_EXCEEDED: 'BUDGET_EXCEEDED',
  // TODO: Add BLOCKED once support for allow list, deny list or max probe limit has been added
}

function ackReceived ({ id: probeId, version }) {
  log.debug('[debugger:devtools_client] Queueing RECEIVED status for probe %s (version: %d)', probeId, version)

  onlyUniqueUpdates(
    STATUSES.RECEIVED, probeId, version,
    () => send(statusPayload(probeId, version, STATUSES.RECEIVED))
  )
}

function ackInstalled ({ id: probeId, version }) {
  log.debug('[debugger:devtools_client] Queueing INSTALLED status for probe %s (version: %d)', probeId, version)

  onlyUniqueUpdates(
    STATUSES.INSTALLED, probeId, version,
    () => send(statusPayload(probeId, version, STATUSES.INSTALLED))
  )
}

function ackEmitting (probe) {
  if (budgetExceededProbes.has(probe)) return

  const { id: probeId, version } = probe
  log.debug('[debugger:devtools_client] Queueing EMITTING status for probe %s (version: %d)', probeId, version)

  onlyUniqueUpdates(
    STATUSES.EMITTING, probeId, version,
    () => send(statusPayload(probeId, version, STATUSES.EMITTING))
  )
}

/**
 * Report that a probe stopped emitting because its budget is exhausted, and return whether the status was queued.
 * Unlike the other statuses, it isn't deduplicated, as a budget can be exhausted again once the probe emitted again.
 *
 * @param {{ id: string, version: number, budget: { limit: number, unit: string } }} probe - The probe.
 */
function ackBudgetExceeded (probe) {
  const { id: probeId, version, budget: { limit, unit } } = probe
  log.debug('[debugger:devtools_client] Queueing BUDGET_EXCEEDED status for probe %s (version: %d)', probeId, version)

  // The hits that used up the budget report `EMITTING` once their events are sent, which can be after this status.
  // Report it now instead, so it can't follow this one.
  ackEmitting(probe)

  const payload = {
    ...statusPayload(probeId, version, STATUSES.BUDGET_EXCEEDED),
    message: `Probe ${probeId} has exceeded its budget of ${limit} events (${unit}).`,
  }
  if (!send(payload)) return false
  budgetExceededProbes.add(probe)
  return true
}

/**
 * Report that a probe emits again after its budget was reported as exceeded, and return whether the status was queued.
 *
 * @param {{ id: string, version: number }} probe - The probe.
 */
function ackBudgetEmitting (probe) {
  const { id: probeId, version } = probe
  log.debug('[debugger:devtools_client] Queueing EMITTING status for probe %s (version: %d) as it emits again',
    probeId, version)

  if (!send(statusPayload(probeId, version, STATUSES.EMITTING))) return false
  budgetExceededProbes.delete(probe)
  // The event of the hit that emits again would otherwise report `EMITTING` too, if the last report has expired
  const key = `${STATUSES.EMITTING}-${probeId}-${version}`
  if (!cache.has(key)) cache.add(key)
  return true
}

function ackError (err, { id: probeId, version }) {
  log.error('[debugger:devtools_client] ackError', err)

  onlyUniqueUpdates(STATUSES.ERROR, probeId, version, () => {
    const payload = statusPayload(probeId, version, STATUSES.ERROR)

    payload.debugger.diagnostics.exception = {
      type: err.code,
      message: err.message,
      stacktrace: err.stack,
    }

    return send(payload)
  })
}

function send (payload) {
  if (jsonBuffer.write(JSON.stringify(payload))) return true

  const { probeId, status } = payload.debugger.diagnostics
  log.debug('[debugger:devtools_client] Dropping %s status for probe %s: diagnostics queue is full', status, probeId)
  guardrailMetrics.eventDropped(DROPPED_REASON.QUEUE_FULL, EVENT_TYPE.DIAGNOSTIC)
  return false
}

/**
 * @param {string} payload - The payload to send
 * @param {() => void} done - Releases the payload from the diagnostics queue
 */
function onFlush (payload, done) {
  log.debug('[debugger:devtools_client] Flushing diagnostics payload buffer')

  const form = new FormData()

  form.append(
    'event',
    payload,
    { filename: 'event.json', contentType: 'application/json; charset=utf-8' }
  )

  const path = config.agentless
    ? `${config.inputPath}?${stringify({ ddtags })}`
    : DEBUGGER_DIAGNOSTICS_V1
  const options = getRequestOptions(config, path, form.getHeaders())

  request(form, options, (err) => {
    done()
    if (err) log.error('[debugger:devtools_client] Error sending diagnostics payload', err)
  })
}

function statusPayload (probeId, probeVersion, status) {
  return {
    ddsource,
    service,
    timestamp: Date.now(),
    debugger: {
      diagnostics: { probeId, runtimeId, probeVersion, status },
    },
  }
}

function onlyUniqueUpdates (type, id, version, fn) {
  const key = `${type}-${id}-${version}`
  if (cache.has(key)) return
  if (fn()) cache.add(key)
}
