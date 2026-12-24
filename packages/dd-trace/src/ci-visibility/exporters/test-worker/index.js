'use strict'

const {
  JEST_WORKER_COVERAGE_PAYLOAD_CODE,
  JEST_WORKER_TRACE_PAYLOAD_CODE,
  JEST_WORKER_TELEMETRY_PAYLOAD_CODE,
  CUCUMBER_WORKER_TRACE_PAYLOAD_CODE,
  CUCUMBER_WORKER_TELEMETRY_PAYLOAD_CODE,
  MOCHA_WORKER_LOGS_PAYLOAD_CODE,
  MOCHA_WORKER_TELEMETRY_PAYLOAD_CODE,
  MOCHA_WORKER_TRACE_PAYLOAD_CODE,
  JEST_WORKER_LOGS_PAYLOAD_CODE,
  PLAYWRIGHT_WORKER_TELEMETRY_PAYLOAD_CODE,
  PLAYWRIGHT_WORKER_TRACE_PAYLOAD_CODE,
  VITEST_WORKER_TRACE_PAYLOAD_CODE,
  VITEST_WORKER_COVERAGE_PAYLOAD_CODE,
  VITEST_WORKER_LOGS_PAYLOAD_CODE,
  VITEST_WORKER_TELEMETRY_PAYLOAD_CODE,
  NODE_TEST_WORKER_TRACE_PAYLOAD_CODE,
  NODE_TEST_WORKER_LOGS_PAYLOAD_CODE,
  NODE_TEST_WORKER_TELEMETRY_PAYLOAD_CODE,
} = require('../../../plugins/util/test')
const getConfig = require('../../../config')
const { getEnvironmentVariable } = require('../../../config/helper')
const { captureHttpClients } = require('../../../exporters/common/http-clients')
const encodeTrace = require('../../encode/trace-object-encoder')
const { NODE_TEST_WORKER_ENV } = require('./node-test')
const Writer = require('./writer')

function getInterprocessTraceCode () {
  const { DD_PLAYWRIGHT_WORKER, DD_VITEST_WORKER } = getConfig()
  if (getEnvironmentVariable('JEST_WORKER_ID')) {
    return JEST_WORKER_TRACE_PAYLOAD_CODE
  }
  if (getEnvironmentVariable('CUCUMBER_WORKER_ID')) {
    return CUCUMBER_WORKER_TRACE_PAYLOAD_CODE
  }
  if (getEnvironmentVariable('MOCHA_WORKER_ID')) {
    return MOCHA_WORKER_TRACE_PAYLOAD_CODE
  }
  if (DD_PLAYWRIGHT_WORKER) {
    return PLAYWRIGHT_WORKER_TRACE_PAYLOAD_CODE
  }
  if (getEnvironmentVariable('TINYPOOL_WORKER_ID') || DD_VITEST_WORKER) {
    return VITEST_WORKER_TRACE_PAYLOAD_CODE
  }
  if (getEnvironmentVariable(NODE_TEST_WORKER_ENV)) {
    return NODE_TEST_WORKER_TRACE_PAYLOAD_CODE
  }
  return null
}

// TODO: make it available with cucumber
function getInterprocessCoverageCode () {
  if (getEnvironmentVariable('JEST_WORKER_ID')) {
    return JEST_WORKER_COVERAGE_PAYLOAD_CODE
  }
  if (getEnvironmentVariable('TINYPOOL_WORKER_ID') || getConfig().DD_VITEST_WORKER) {
    return VITEST_WORKER_COVERAGE_PAYLOAD_CODE
  }
  return null
}

function getInterprocessLogsCode () {
  if (getEnvironmentVariable('JEST_WORKER_ID')) {
    return JEST_WORKER_LOGS_PAYLOAD_CODE
  }
  if (getEnvironmentVariable('MOCHA_WORKER_ID') === 'webdriverio') {
    return MOCHA_WORKER_LOGS_PAYLOAD_CODE
  }
  if (getEnvironmentVariable('TINYPOOL_WORKER_ID') || getConfig().DD_VITEST_WORKER) {
    return VITEST_WORKER_LOGS_PAYLOAD_CODE
  }
  if (getEnvironmentVariable(NODE_TEST_WORKER_ENV)) {
    return NODE_TEST_WORKER_LOGS_PAYLOAD_CODE
  }
  return null
}

function getInterprocessTelemetryCode () {
  if (getEnvironmentVariable('JEST_WORKER_ID')) {
    return JEST_WORKER_TELEMETRY_PAYLOAD_CODE
  }
  if (getEnvironmentVariable('CUCUMBER_WORKER_ID')) {
    return CUCUMBER_WORKER_TELEMETRY_PAYLOAD_CODE
  }
  if (getEnvironmentVariable('MOCHA_WORKER_ID')) {
    return MOCHA_WORKER_TELEMETRY_PAYLOAD_CODE
  }
  const { DD_PLAYWRIGHT_WORKER, DD_VITEST_WORKER } = getConfig()
  if (DD_PLAYWRIGHT_WORKER) {
    return PLAYWRIGHT_WORKER_TELEMETRY_PAYLOAD_CODE
  }
  if (getEnvironmentVariable('TINYPOOL_WORKER_ID') || DD_VITEST_WORKER) {
    return VITEST_WORKER_TELEMETRY_PAYLOAD_CODE
  }
  if (getEnvironmentVariable(NODE_TEST_WORKER_ENV)) {
    return NODE_TEST_WORKER_TELEMETRY_PAYLOAD_CODE
  }
  return null
}

/**
 * Sends trace, coverage, log and telemetry payloads from workers to the test framework's main process.
 */
class TestWorkerCiVisibilityExporter {
  constructor () {
    // Test workers send logs and telemetry from the processes that run test code and its HTTP mocks.
    captureHttpClients()
    const interprocessTraceCode = getInterprocessTraceCode()
    const interprocessCoverageCode = getInterprocessCoverageCode()
    const interprocessLogsCode = getInterprocessLogsCode()
    const interprocessTelemetryCode = getInterprocessTelemetryCode()

    const includeAgentFields = !getConfig().testOptimization.DD_CIVISIBILITY_AGENTLESS_ENABLED
    this._writer = new Writer(interprocessTraceCode, encodeTrace.bind(null, includeAgentFields))
    this._coverageWriter = new Writer(interprocessCoverageCode)
    this._logsWriter = new Writer(interprocessLogsCode)
    if (interprocessTelemetryCode) {
      this._telemetryWriter = new Writer(interprocessTelemetryCode)
      this.exportTelemetry = function (telemetryEvent) {
        this._telemetryWriter.append(telemetryEvent)
      }
    }
  }

  export (payload) {
    this._writer.append(payload)
  }

  exportCoverage ({ sessionId, suiteId, files }) {
    this._coverageWriter.append({ sessionId: sessionId.toString(), suiteId: suiteId?.toString(), files })
  }

  exportDiLogs (_testEnvironmentMetadata, logMessage) {
    this._logsWriter.append(logMessage)
  }

  /**
   * @param {(error?: Error) => void} [onDone]
   */
  flush (onDone) {
    if (!onDone) {
      this._writer.flush()
      this._coverageWriter.flush()
      this._logsWriter.flush()
      if (this._telemetryWriter) {
        this._telemetryWriter.flush()
      }
      return
    }

    let pendingWriters = this._telemetryWriter ? 4 : 3
    let flushError
    const onWriterFlushed = (error) => {
      flushError ||= error
      pendingWriters--
      if (pendingWriters === 0) onDone(flushError)
    }

    this._writer.flush(onWriterFlushed)
    this._coverageWriter.flush(onWriterFlushed)
    this._logsWriter.flush(onWriterFlushed)
    this._telemetryWriter?.flush(onWriterFlushed)
  }
}

module.exports = TestWorkerCiVisibilityExporter
