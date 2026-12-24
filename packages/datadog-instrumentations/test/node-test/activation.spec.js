'use strict'

const assert = require('node:assert/strict')
const { AsyncResource } = require('node:async_hooks')
const path = require('node:path')

const { channel } = require('dc-polyfill')
const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

const instrumentationLoadCh = channel('dd-trace:instrumentation:load')
const moduleLoadStartCh = channel('dd-trace:moduleLoadStart')

describe('node:test activation', () => {
  /** @type {Record<string, unknown>} */
  let env
  let argv
  let execArgv
  let loaded
  let log
  let patchTestPrototype

  const onLoad = ({ name }) => loaded.push(name)

  beforeEach(() => {
    env = {}
    loaded = []
    log = { warn: sinon.spy(), error: sinon.spy() }
    patchTestPrototype = sinon.spy()
    argv = process.argv
    execArgv = process.execArgv
    process.argv = [process.execPath, __filename.replace('activation.spec.js', 'missing.js')]
    process.execArgv = []
    instrumentationLoadCh.subscribe(onLoad)
  })

  afterEach(() => {
    process.argv = argv
    process.execArgv = execArgv
    instrumentationLoadCh.unsubscribe(onLoad)
    // Whatever is still waiting stops here.
    instrumentationLoadCh.publish({ name: 'mocha' })
    // The hook disables itself with the first test it sees.
    createTest()
  })

  function activate () {
    const getValue = name => env[name]
    proxyquire('../../src/node-test', {
      '../../dd-trace/src/config/helper': { getEnvironmentVariable: getValue, getValueFromEnvSources: getValue },
      '../../dd-trace/src/log': log,
      './node-test/runner': { patchTestPrototype, '@noCallThru': true },
      './node-test/session': { SessionHost: class {}, '@noCallThru': true },
    }).activate()
  }

  /**
   * @param {string[]} [methods]
   */
  function createTest (methods = []) {
    class Test extends AsyncResource {
      constructor () {
        super('Test')
      }
    }
    for (const method of methods) Test.prototype[method] = () => {}
    class Suite extends Test {}
    return { Test, test: new Suite() }
  }

  const supportedMethods = ['run', 'postRun', 'createHook', 'createSubtest', 'getRunArgs', 'isClearToSend', 'start']

  it('patches the base class of the first test with --test', () => {
    process.execArgv = ['--test']
    activate()
    assert.deepEqual(loaded, ['node-test'])

    const { Test } = createTest(supportedMethods)
    createTest(supportedMethods)

    sinon.assert.calledOnce(patchTestPrototype)
    assert.equal(patchTestPrototype.firstCall.args[0], Test.prototype)
  })

  it('leaves versions of Node.js that it does not know alone', () => {
    process.execArgv = ['--test']
    activate()
    createTest(supportedMethods.slice(1))

    sinon.assert.notCalled(patchTestPrototype)
    sinon.assert.calledOnce(log.warn)
    sinon.assert.notCalled(log.error)
  })

  it('starts when the entry file uses node:test', () => {
    process.argv = [process.execPath, path.join(__dirname, 'activation.spec.js')]
    activate()

    assert.deepEqual(loaded, ['node-test'])
  })

  it('starts when something loads node:test', () => {
    activate()
    assert.deepEqual(loaded, [])

    moduleLoadStartCh.publish({ filename: 'node:fs' })
    assert.deepEqual(loaded, [])

    moduleLoadStartCh.publish({ filename: 'node:test' })
    assert.deepEqual(loaded, ['node-test'])
  })

  it('stops waiting when another framework loads', () => {
    activate()
    instrumentationLoadCh.publish({ name: 'vitest' })
    moduleLoadStartCh.publish({ filename: 'node:test' })

    assert.deepEqual(loaded, ['vitest'])
  })

  it('does not start with --watch', () => {
    process.execArgv = ['--test', '--watch']
    activate()

    assert.deepEqual(loaded, [])
  })

  it('does not start when the integration is disabled', () => {
    process.execArgv = ['--test']
    env.DD_TRACE_NODE_TEST_ENABLED = false
    activate()

    assert.deepEqual(loaded, [])
  })

  it('does not start in the processes of a coordinator that is not instrumented', () => {
    process.execArgv = ['--test']
    env.NODE_TEST_CONTEXT = 'child-v8'
    activate()

    assert.deepEqual(loaded, [])
  })
})
