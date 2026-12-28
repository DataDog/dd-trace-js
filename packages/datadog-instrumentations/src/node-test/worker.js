'use strict'

const { getChannelPromise } = require('../helpers/channel')
const { channel } = require('../helpers/instrument')
const log = require('../../../dd-trace/src/log')
const {
  NODE_TEST_WORKER_COVERAGE_PAYLOAD_CODE,
  NODE_TEST_WORKER_EMPTY_PAYLOAD_CODE,
  NODE_TEST_WORKER_ERROR_PAYLOAD_CODE,
} = require('../../../dd-trace/src/plugins/util/test')
const { startCoverage, takeCoverage } = require('./coverage')
const { getFailedRootHooks, getTestError, holdReporterEnd, isSuite, noop } = require('./internals')

const workerConfigureCh = channel('ci:node-test:worker:configure')
const workerFinishCh = channel('ci:node-test:worker:finish')
const logSubmissionFlushCh = channel('ci:log-submission:flush')

const { beforeExitHandlers } = globalThis[Symbol.for('dd-trace')] ?? {}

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
  #hasTests = false
  /** @type {Promise<void>|undefined} */
  #emptyFileSent
  /** @type {Array<Promise<void>>} */
  #errorsSent = []
  #mode

  /**
   * @param {string} mode
   */
  constructor (mode) {
    this.#mode = mode
    // Without this, a test that listens to `message` or `disconnect` would keep the process alive.
    process.channel?.unref?.()
    if (mode === COVERAGE_MODE) startCoverage()
    this.#ready = this.#waitForConfiguration()

    process.on('uncaughtExceptionMonitor', error => this.#sendError(error, false))
    // Files that do not declare anything do not have a root test that finishes.
    beforeExitHandlers?.add(() => { this.#reportEmptyFile() })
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

  /**
   * @param {import('./internals').NodeTest} test
   */
  getSuite (test) {
    if (!isSuite(test)) this.#hasTests = true
    return this.#suite
  }

  /**
   * The coordinator can not tell a file without tests from one that could not report them, such as one that exits in
   * the middle of a test.
   */
  #reportEmptyFile () {
    if (this.#hasTests) return
    this.#emptyFileSent ??= this.#send(NODE_TEST_WORKER_EMPTY_PAYLOAD_CODE)
    return this.#emptyFileSent
  }

  /**
   * @param {import('./internals').NodeTest} test
   * @param {() => Promise<void>} run
   */
  runFileTest (test, run) {
    return run()
  }

  onDeclaration () {}

  // The coordinator knows when the process finishes.
  onTeardown () {}

  /**
   * @param {import('./internals').NodeTest} suite
   */
  reportSuiteFailure (suite) {
    this.#sendError(getTestError(suite), true)
  }

  /**
   * The process can exit as soon as the reporter ends, so everything has to be sent before.
   *
   * @param {import('./internals').NodeTest} root
   * @param {() => void} postRun
   */
  finishRoot (root, postRun) {
    const endReporter = holdReporterEnd(root, postRun)
    if (!endReporter) return
    if (this.#isFinished) return endReporter()
    this.#isFinished = true
    for (const hook of getFailedRootHooks(root)) this.reportSuiteFailure(hook)

    const pending = [
      getChannelPromise(workerFinishCh),
      getChannelPromise(logSubmissionFlushCh),
      ...this.#errorsSent,
      this.#reportEmptyFile(),
    ]
    if (this.#mode === COVERAGE_MODE && this.#suite) {
      const files = takeCoverage(this.#suite.configuration.repositoryRoot)
      if (files) pending.push(this.#send(NODE_TEST_WORKER_COVERAGE_PAYLOAD_CODE, files))
    }
    Promise.all(pending).then(endReporter)
  }

  /**
   * @param {Error|undefined} error
   * @param {boolean} isSuiteFailure
   */
  #sendError (error, isSuiteFailure) {
    this.#errorsSent.push(this.#send(NODE_TEST_WORKER_ERROR_PAYLOAD_CODE, {
      isSuiteFailure,
      name: error?.name,
      message: error?.message ?? String(error),
      stack: error?.stack,
    }))
  }

  /**
   * @param {number} code
   * @param {unknown} [payload]
   * @returns {Promise<void>} Resolves once it is sent, or once it is clear that it can not be.
   */
  #send (code, payload) {
    return new Promise(resolve => {
      if (!process.connected || !process.send) return resolve()
      try {
        process.send([code, payload], () => resolve())
      } catch (error) {
        log.error('Could not send node:test data to the coordinator', error)
        resolve()
      }
    })
  }
}

module.exports = { CONFIGURATION_COMMAND, COVERAGE_MODE, Worker }
