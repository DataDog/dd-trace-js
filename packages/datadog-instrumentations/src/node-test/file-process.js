'use strict'

const { ChildProcess } = require('node:child_process')

const { NODE_TEST_WORKER_ENV } = require('../../../dd-trace/src/ci-visibility/exporters/test-worker/node-test')
const log = require('../../../dd-trace/src/log')
const { noop } = require('./internals')
const { CONFIGURATION_COMMAND, COVERAGE_MODE } = require('./worker')

const DISCONNECT_TIMEOUT_MS = 5000

/**
 * Calls a function that starts the process of a test file, and connects that process to this one. `node --test` gives
 * no access to the process and does not open an IPC channel.
 *
 * @template T
 * @param {object} options
 * @param {() => T} options.start Has to start the process synchronously.
 * @param {import('./configuration').SuiteConfiguration} options.configuration
 * @param {string} options.frameworkVersion
 * @param {(message: unknown) => void} options.onMessage
 * @param {(disconnected: Promise<void>) => void} options.onConnect
 * @returns {T}
 */
function startFileProcess ({ start, configuration, frameworkVersion, onMessage, onConnect }) {
  const { prototype } = ChildProcess
  const { spawn } = prototype

  prototype.spawn = function (options) {
    prototype.spawn = spawn
    if (Array.isArray(options?.stdio) && Array.isArray(options.envPairs)) {
      // Node.js already opens a channel when it watches the files.
      if (!options.stdio.includes('ipc')) options.stdio = [...options.stdio, 'ipc']
      options.envPairs.push(`${NODE_TEST_WORKER_ENV}=${configuration.isCodeCoverageEnabled ? COVERAGE_MODE : '1'}`)
    }

    const result = spawn.apply(this, arguments)
    if (this.connected) {
      this.on('message', onMessage)
      onConnect(waitForDisconnect(this))
      this.send({ cmd: CONFIGURATION_COMMAND, configuration, frameworkVersion }, error => {
        if (error) log.warn('Could not configure the node:test process of %s', configuration.testSuite)
      })
    }
    return result
  }

  try {
    return start()
  } finally {
    prototype.spawn = spawn
  }
}

/**
 * Messages can still be in the channel when the process exits.
 *
 * @param {ChildProcess} child
 * @returns {Promise<void>}
 */
function waitForDisconnect (child) {
  return new Promise(resolve => {
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timeout
    child.once('disconnect', () => {
      clearTimeout(timeout)
      resolve()
    })
    child.once('exit', () => {
      if (!child.connected) return
      // Something the test started may have inherited the channel.
      timeout = setTimeout(() => {
        if (child.connected) child.disconnect()
        resolve()
      }, DISCONNECT_TIMEOUT_MS)
    })
    child.once('error', noop)
  })
}

module.exports = { startFileProcess }
