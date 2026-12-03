'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

require('../setup/core')

const load = proxyquire.noPreserveCache()

describe('External Logger while the MicroVM is frozen', () => {
  const interval = 10_000
  let clock
  let externalLogger
  let https
  let lifecycle
  let sent

  beforeEach(() => {
    clock = sinon.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    sent = []
    https = {
      request: sinon.stub().callsFake(() => {
        const chunks = []
        return {
          once () {},
          write (chunk) { chunks.push(chunk) },
          end () { sent.push(JSON.parse(chunks.join('')).map(log => log.message)) },
        }
      }),
    }
    lifecycle = load('../../src/microvm-lifecycle', {})

    const { ExternalLogger } = load('../../src/external-logger/src', {
      https,
      '../../log': { debug: sinon.stub(), error: sinon.stub(), info: sinon.stub() },
      '../../microvm-lifecycle': lifecycle,
    })
    externalLogger = new ExternalLogger({
      ddsource: 'logging_from_space',
      hostname: 'mac_desktop',
      apiKey: 'API_KEY_PLACEHOLDER',
      interval,
      limit: 10,
    })
  })

  afterEach(() => {
    externalLogger.shutdown()
    clock.restore()
  })

  /**
   * @param {string} message
   */
  function log (message) {
    externalLogger.log({ message, level: 'info' }, undefined, {})
  }

  it('sends nothing and drops the queue when flushed while frozen', async () => {
    log('before freeze')
    lifecycle.freeze()

    await new Promise(resolve => externalLogger.flush(resolve))

    sinon.assert.notCalled(https.request)
    assert.deepStrictEqual(externalLogger.queue, [])
  })

  it('runs one interval for a logger created while frozen', () => {
    lifecycle.freeze()
    const { ExternalLogger } = load('../../src/external-logger/src', {
      https,
      '../../log': { debug: sinon.stub(), error: sinon.stub(), info: sinon.stub() },
      '../../microvm-lifecycle': lifecycle,
    })
    const created = new ExternalLogger({ ddsource: 'logging_from_space', apiKey: 'API_KEY_PLACEHOLDER', interval })

    lifecycle.thaw()

    // The first logger and the one created while frozen each run a single interval.
    assert.strictEqual(clock.countTimers(), 2)
    created.shutdown()
  })

  it('drops the logs queued while frozen at the thaw and resumes the interval', () => {
    lifecycle.freeze()
    log('while frozen')

    lifecycle.thaw()
    clock.tick(interval)

    sinon.assert.notCalled(https.request)

    log('after thaw')
    clock.tick(interval)

    assert.deepStrictEqual(sent, [['after thaw']])
  })
})
