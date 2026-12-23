'use strict'

const { getChannelPromise } = require('../helpers/channel')
const { channel } = require('../helpers/instrument')
const log = require('../../../dd-trace/src/log')
const {
  NODE_TEST_WORKER_COVERAGE_PAYLOAD_CODE,
  NODE_TEST_WORKER_ERROR_PAYLOAD_CODE,
} = require('../../../dd-trace/src/plugins/util/test')
const { startCoverage, takeCoverage } = require('./coverage')
const { holdReporterEnd, noop } = require('./internals')

const workerConfigureCh = channel('ci:node-test:worker:configure')
const workerFinishCh = channel('ci:node-test:worker:finish')
const logSubmissionFlushCh = channel('ci:log-submission:flush')

// Node.js delivers messages with this prefix as `internalMessage`, so tests that listen to `message` do not see them.
const CONFIGURATION_COMMAND = 'NODE_DD_TEST_OPTIMIZATION_CONFIGURATION'
const COVERAGE_MODE = 'coverage'
const CONNECTION_CHECK_INTERVAL_MS = 100

/**
 * Runs the tests of one file in a process that `node --test` started. The session belongs to the coordinator.
 *
 * @implements {import('./runner').RunnerHost}
 */
class Worker {
  /** @type {import('./runner').RunnerSuite|undefined} */
  #suite
  /** @type {Promise<void>|undefined} */
  #ready
  #isFinished = false
  #mode

  /**
   * @param {string} mode
   */
  constructor (mode) {
    this.#mode = mode
    if (mode === COVERAGE_MODE) startCoverage()
    this.#ready = this.#waitForConfiguration()

    process.on('uncaughtExceptionMonitor', error => {
      this.#send(NODE_TEST_WORKER_ERROR_PAYLOAD_CODE, {
        name: error?.name,
        message: error?.message ?? String(error),
        stack: error?.stack,
      })
    })
  }

  #waitForConfiguration () {
    return new Promise(resolve => {
      const done = () => {
        clearInterval(interval)
        process.off('internalMessage', onMessage)
        this.#ready = undefined
        resolve()
      }
      const onMessage = message => {
        if (message?.cmd !== CONFIGURATION_COMMAND) return
        const { configuration, frameworkVersion } = message
        workerConfigureCh.publish({
          repositoryRoot: configuration.repositoryRoot,
          codeOwnersEntries: configuration.codeOwnersEntries,
          frameworkVersion,
        })
        this.#suite = { configuration, onExecution: noop }
        done()
      }
      // Listening does not keep the process alive, so without the interval it could exit before running any test.
      const interval = setInterval(() => {
        if (!process.connected) done()
      }, CONNECTION_CHECK_INTERVAL_MS)
      process.on('internalMessage', onMessage)
    })
  }

  prepare () {
    return this.#ready
  }

  getSuite () {
    return this.#suite
  }

  /**
   * @param {import('./internals').NodeTest} test
   * @param {() => Promise<void>} run
   */
  runFileTest (test, run) {
    return run()
  }

  /**
   * @param {import('./internals').NodeTest} root
   * @param {() => void} postRun
   */
  finishRoot (root, postRun) {
    if (logSubmissionFlushCh.hasSubscribers) {
      const endReporter = holdReporterEnd(root, postRun)
      if (endReporter) getChannelPromise(logSubmissionFlushCh).then(endReporter)
    } else {
      postRun()
    }
    if (this.#isFinished) return
    this.#isFinished = true

    if (this.#mode === COVERAGE_MODE && this.#suite) {
      const files = takeCoverage(this.#suite.configuration.repositoryRoot)
      if (files) this.#send(NODE_TEST_WORKER_COVERAGE_PAYLOAD_CODE, files)
    }
    // The IPC channel does not need the event loop to deliver what is already written.
    getChannelPromise(workerFinishCh)
  }

  /**
   * @param {number} code
   * @param {unknown} payload
   */
  #send (code, payload) {
    if (!process.connected) return
    try {
      process.send?.([code, payload], noop)
    } catch (error) {
      log.error('Could not send node:test data to the coordinator', error)
    }
  }
}

module.exports = { CONFIGURATION_COMMAND, COVERAGE_MODE, Worker }
