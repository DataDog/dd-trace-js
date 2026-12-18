'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')

const { describe, it } = require('mocha')

describe('Lambda cold-start collector ownership', () => {
  for (const change of ['unchanged', 'replacement', 'refresh', 'partial']) {
    it(`checks completed module exports once and preserves ${change} ownership`, () => {
      const file = require.resolve('./fixtures/cold-start-data')
      const partial = require.resolve('./fixtures/cold-start-pending-owner')
      const script = `
        const assert = require('node:assert/strict')
        const sinon = require('sinon')
        const clock = sinon.useFakeTimers({ now: 1000, toFake: ['Date'] })
        const native = require(${JSON.stringify(require.resolve('../../src/lambda/cold-start'))})
        native.initialize()
        require(${JSON.stringify(require.resolve('../../../..'))}).init({
          startupLogs: false, runtimeMetrics: false, remoteConfig: { enabled: false }
        })
        let scans = 0
        const keys = Object.keys
        const scan = sinon.stub(Object, 'keys').callsFake(value => {
          if (Array.isArray(value) && value.length === 1000 && value[999] === 999) {
            scans++
            clock.tick(50)
          }
          return keys(value)
        })
        native.clearTraceTree()
        const data = require(${JSON.stringify(file)})
        require(${JSON.stringify(file)})
        require(${JSON.stringify(file)})
        const nodes = native.getTraceTree().filter(node => node.filename === ${JSON.stringify(file)})
        assert.strictEqual(nodes.length, 3)
        assert.deepStrictEqual(nodes.map(node => node.endTime - node.startTime), [0, 0, 0],
          'ownership inspection must not inflate recorded require duration')
        assert.strictEqual(scans, 1, 'cached data exports must not be re-enumerated')
        scan.restore()
        if (${JSON.stringify(change)} !== 'unchanged') {
          const handler = () => {}
          handler._ddWrapped = true
          if (${JSON.stringify(change)} === 'replacement') {
            require.cache[${JSON.stringify(file)}].exports = { handler }
            require(${JSON.stringify(file)})
          } else if (${JSON.stringify(change)} === 'refresh') {
            data.handler = handler
            native.initialize()
          } else {
            require(${JSON.stringify(partial)})
          }
          assert.strictEqual(native.getTraceTree().length, 0, 'yield to the legacy invocation owner')
          require('node:fs')
          assert.strictEqual(native.getTraceTree().length, 0, 'capture stays stopped')
        }
        clock.restore()
      `
      const result = spawnSync(process.execPath, ['--eval', script], {
        env: {
          ...process.env,
          AWS_LAMBDA_FUNCTION_NAME: 'cached-ownership',
          DD_TRACE_ENABLED: 'true',
          DD_INJECT_FORCE: 'true',
          DD_COLD_START_TRACING: 'true',
        },
        encoding: 'utf8',
        timeout: 5000,
      })
      assert.strictEqual(result.status, 0, result.stderr || result.stdout)
    })
  }

  for (const order of ['shim-first', 'tracer-first']) {
    it(`yields capture to the source shim collector with ${order}`, () => {
      const script = `
        const assert = require('node:assert/strict')
        const sinon = require('sinon')
        const clock = globalThis.lambdaColdStartClock = sinon.useFakeTimers({ now: 1000, toFake: ['Date'] })
        const loadShim = () => {
          const shim = require(
            ${JSON.stringify(require.resolve('./fixtures/datadog-lambda-js/runtime/require-tracer'))}
          )
          shim.subscribeToDC()
          return shim
        }
        const native = require(${JSON.stringify(require.resolve('../../src/lambda/cold-start'))})
        native.initialize()
        let shim
        if (${JSON.stringify(order)} === 'shim-first') shim = loadShim()
        require(${JSON.stringify(require.resolve('../../../..'))}).init({
          startupLogs: false, runtimeMetrics: false, remoteConfig: { enabled: false }
        })
        if (!shim) {
          assert.ok(native.getTraceTree().length > 0)
          shim = loadShim()
        }
        native.initialize()
        native.initialize()
        require(${JSON.stringify(require.resolve('./fixtures/cold-start-parent'))})
        assert.strictEqual(native.getTraceTree().length, 0)
        assert.ok(shim.getTraceTree().length > 0)
        shim.clearTraceTree()
        require(${JSON.stringify(require.resolve('./fixtures/cold-start-warm'))})
        assert.strictEqual(native.getTraceTree().length, 0)
        assert.strictEqual(shim.getTraceTree().length, 1)
        clock.restore()
      `
      const result = spawnSync(process.execPath, ['--eval', script], {
        env: {
          ...process.env,
          AWS_LAMBDA_FUNCTION_NAME: 'collector-ownership',
          DD_TRACE_ENABLED: 'true',
          DD_INJECT_FORCE: 'true',
          DD_COLD_START_TRACING: 'true',
        },
        encoding: 'utf8',
        timeout: 5000,
      })
      assert.strictEqual(result.status, 0, result.stderr || result.stdout)
    })
  }

  for (const [fixture, owned] of [
    ['cold-start-owned-handler', true], ['cold-start-named-owner', true], ['cold-start-unowned-handler', false],
  ]) {
    for (const first of [true, false]) {
      it(`recognizes ${fixture} with the exported marker loaded ${first ? 'before' : 'after'} the tracer`, () => {
        const file = require.resolve('./fixtures/' + fixture)
        const script = `
          const assert = require('node:assert/strict')
          const native = require(${JSON.stringify(require.resolve('../../src/lambda/cold-start'))})
          native.initialize()
          if (${first}) require(${JSON.stringify(file)})
          require(${JSON.stringify(require.resolve('../../../..'))}).init({
            startupLogs: false, runtimeMetrics: false, remoteConfig: { enabled: false }
          })
          if (!${first}) require(${JSON.stringify(file)})
          native.initialize()
          native.initialize()
          assert.strictEqual(native.getTraceTree().length === 0, ${owned})
        `
        const result = spawnSync(process.execPath, ['--eval', script], {
          env: {
            ...process.env,
            AWS_LAMBDA_FUNCTION_NAME: 'export-ownership',
            DD_TRACE_ENABLED: 'true',
            DD_INJECT_FORCE: 'true',
            DD_COLD_START_TRACING: 'true',
          },
          encoding: 'utf8',
          timeout: 5000,
        })
        assert.strictEqual(result.status, 0, result.stderr || result.stdout)
      })
    }
  }
})
