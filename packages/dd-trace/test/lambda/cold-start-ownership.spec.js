'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')

const { describe, it } = require('mocha')

describe('Lambda cold-start collector ownership', () => {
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
        let shim
        if (${JSON.stringify(order)} === 'shim-first') shim = loadShim()
        require(${JSON.stringify(require.resolve('../../../..'))}).init({
          startupLogs: false, runtimeMetrics: false, remoteConfig: { enabled: false }
        })
        const native = require(${JSON.stringify(require.resolve('../../src/lambda/cold-start'))})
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
          DD_LAMBDA_HANDLER: 'index.handler',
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
          if (${first}) require(${JSON.stringify(file)})
          require(${JSON.stringify(require.resolve('../../../..'))}).init({
            startupLogs: false, runtimeMetrics: false, remoteConfig: { enabled: false }
          })
          const native = require(${JSON.stringify(require.resolve('../../src/lambda/cold-start'))})
          if (!${first}) require(${JSON.stringify(file)})
          native.initialize()
          native.initialize()
          assert.strictEqual(native.getTraceTree().length === 0, ${owned})
        `
        const result = spawnSync(process.execPath, ['--eval', script], {
          env: {
            ...process.env,
            AWS_LAMBDA_FUNCTION_NAME: 'export-ownership',
            DD_LAMBDA_HANDLER: 'index.handler',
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
