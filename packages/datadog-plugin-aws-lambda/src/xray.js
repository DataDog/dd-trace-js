'use strict'

const crypto = require('node:crypto')
const dgram = require('node:dgram')

const { storage } = require('../../datadog-core')

const { getEnvironmentVariable } = require('../../dd-trace/src/config/helper')
const log = require('../../dd-trace/src/log')
const { getAWSTraceHeader, parseAWSTraceHeader } = require('./context/xray')

const legacyStorage = storage('legacy')

/** @param {Record<string, unknown>} metadata Extracted Datadog trace context. */
function addMetadata (metadata) {
  add('trace', metadata)
}

/** @param {import('./context/step-functions').StepFunctionContext} context Source Step Functions context. */
function addStepFunctionContext (context) {
  add('root_span_metadata', context)
}

/** @param {Record<string, string|undefined>} tags Completed invocation's trigger tags. */
function addLambdaTriggerTags (tags) {
  add('lambda_function_tags', tags)
}

/**
 * Emit the shim's X-Ray metadata protocol without adding a tracer span or an invocation flush barrier.
 * @param {string} key Source metadata key.
 * @param {Record<string, unknown>} metadata Source metadata payload.
 */
function add (key, metadata) {
  const header = getAWSTraceHeader()
  const context = header === undefined ? undefined : parseAWSTraceHeader(header)
  if (!context || parseInt(context.sampled, 10) !== 1) return

  const time = Date.now() * 0.001
  const segment = JSON.stringify({
    id: crypto.randomBytes(8).toString('hex'),
    trace_id: context.traceId,
    parent_id: context.parentId,
    name: 'datadog-metadata',
    start_time: time,
    end_time: time,
    type: 'subsegment',
    metadata: { datadog: { [key]: metadata } },
  })
  // eslint-disable-next-line eslint-rules/eslint-non-prefix-env-names -- Per-invocation daemon, not cached config.
  const daemon = getEnvironmentVariable('AWS_XRAY_DAEMON_ADDRESS')
  if (daemon === undefined) return
  const parts = daemon.split(':')
  if (parts.length <= 1) return

  // Preserve the source's host:first-port parsing, including additional colon-separated fields.
  const port = parseInt(parts[1], 10)
  const address = parts[0]
  const message = Buffer.from(`{"format": "json", "version": 1}\n${segment}`)
  // DNS resolution during UDP bind/send is tracer traffic, outside the invocation trace.
  legacyStorage.run({ noop: true }, () => {
    let socket
    let closed = false
    const close = () => {
      if (!socket || closed) return
      closed = true
      socket.removeListener('error', onError)
      try {
        socket.close()
      } catch (error) {
        log.debug('Unable to close Lambda X-Ray socket: %s', error)
      }
    }
    const onError = error => {
      close()
      log.debug('Unable to send Lambda X-Ray metadata: %s', error)
    }
    try {
      socket = dgram.createSocket('udp4')
      // Bind errors are emitted asynchronously and cannot reach the send try/catch.
      socket.once('error', onError)
      socket.send(message, 0, message.length, port, address, (error, bytes) => {
        close()
        log.debug('Xray daemon received metadata payload: %j', { error, bytes })
      })
    } catch (error) {
      if (error instanceof Error) {
        close()
        log.debug('Error occurred submitting to Xray daemon: %s', error)
      }
    }
  })
}

module.exports = { addMetadata, addStepFunctionContext, addLambdaTriggerTags }
