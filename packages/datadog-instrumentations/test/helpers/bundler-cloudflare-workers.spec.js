'use strict'

const assert = require('node:assert/strict')
const { AsyncLocalStorage } = require('node:async_hooks')
const nativeDiagnosticsChannel = require('node:diagnostics_channel')
const fs = require('node:fs')
const path = require('node:path')
const { setImmediate } = require('node:timers/promises')

const { describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

const { optionalDependencies } = require('../../../../package.json')
const {
  DIAGNOSTICS_CHANNEL_PATTERN,
  REPLACED_MODULE_PATTERN,
  UNSUPPORTED_DEPENDENCY_PATTERN,
  isWorkersBuild,
  replaceModule,
} = require('../../src/helpers/bundler-cloudflare-workers')

/**
 * Evaluates an installed module the way bundles for Cloudflare Workers contain it.
 *
 * @param {string} modulePath
 * @param {Function} [setTimeout]
 */
function requireReplaced (modulePath, setTimeout) {
  assert.match(modulePath, REPLACED_MODULE_PATTERN)

  const source = fs.readFileSync(modulePath, 'utf8')
  const replaced = replaceModule(modulePath, source)
  assert.notStrictEqual(replaced, source)

  const module = { exports: {} }
  // eslint-disable-next-line no-new-func
  new Function('module', 'exports', 'require', 'setTimeout', replaced)(module, module.exports, require, setTimeout)
  return module.exports
}

describe('bundler-cloudflare-workers', () => {
  it('recognizes builds by their export conditions', () => {
    assert.strictEqual(isWorkersBuild(['workerd', 'worker', 'browser']), true)
    assert.strictEqual(isWorkersBuild(['node', 'import']), false)
    assert.strictEqual(isWorkersBuild([]), false)
    assert.strictEqual(isWorkersBuild(undefined), false)
  })

  it('leaves out the optional dependencies that need more than JavaScript', () => {
    // Pure JavaScript, and used by the features that work on Cloudflare Workers.
    const supported = new Set(['@opentelemetry/api', '@opentelemetry/api-logs'])

    for (const name of Object.keys(optionalDependencies)) {
      assert.strictEqual(UNSUPPORTED_DEPENDENCY_PATTERN.test(name), !supported.has(name), name)
      assert.strictEqual(UNSUPPORTED_DEPENDENCY_PATTERN.test(`${name}/subpath`), !supported.has(name), name)
      assert.strictEqual(UNSUPPORTED_DEPENDENCY_PATTERN.test(`${name}-other`), false, name)
    }
  })

  it('matches both names of the diagnostics channel module', () => {
    for (const [name, expected] of [
      ['diagnostics_channel', true],
      ['node:diagnostics_channel', true],
      ['diagnostics_channel/subpath', false],
      ['./diagnostics_channel', false],
    ]) {
      assert.strictEqual(DIAGNOSTICS_CHANNEL_PATTERN.test(name), expected, name)
    }
  })

  it('makes dc-polyfill use channels of its own', () => {
    const checksPath = path.join(path.dirname(require.resolve('dc-polyfill')), 'checks.js')
    const checks = requireReplaced(checksPath)
    const stub = { '@noCallThru': true }
    for (const name of Object.keys(require(checksPath))) stub[name] = checks[name]
    const { channel, tracingChannel } = proxyquire('dc-polyfill', { './checks.js': stub })
    const name = 'apm:test:own-channel'
    const storage = new AsyncLocalStorage()
    const messages = []
    const own = channel(name)

    assert.notStrictEqual(own, nativeDiagnosticsChannel.channel(name))
    assert.strictEqual(own.hasSubscribers, false)
    own.bindStore(storage, message => message.store)
    assert.strictEqual(own.hasSubscribers, true)
    own.subscribe(message => messages.push(message))

    const message = { store: {} }
    assert.strictEqual(own.runStores(message, () => storage.getStore()), message.store)
    assert.deepStrictEqual(messages, [message])
    assert.strictEqual(typeof tracingChannel(name).tracePromise, 'function')
  })

  it('keeps import-in-the-middle from starting timers for undefined exports', async () => {
    const setTimeout = sinon.stub()
    const { ModuleBinder } = requireReplaced(require.resolve('import-in-the-middle/lib/register.js'), setTimeout)
    const source = { late: undefined, never: undefined }
    const written = []
    const binder = new ModuleBinder(source, ['late', 'never'], (index, value) => { written[index] = value })

    binder.flush()
    source.late = 'value'
    await setImmediate()

    assert.deepStrictEqual(written, ['value', undefined])
    sinon.assert.notCalled(setTimeout)
  })
})
