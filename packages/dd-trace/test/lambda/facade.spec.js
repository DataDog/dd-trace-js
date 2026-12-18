'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { createRequire } = require('node:module')
const path = require('node:path')

const { describe, it } = require('mocha')

const lambda = require('../../src/lambda/facade')

const pluginPath = require.resolve('../../../datadog-plugin-aws-lambda/src')
const tracerInit = `require(${JSON.stringify(require.resolve('../../../..'))}).init({
  startupLogs: false, runtimeMetrics: false, remoteConfig: { enabled: false }
})`
const facadeRequire = `require(${JSON.stringify(require.resolve('../../src/lambda/facade'))})`

/**
 * @param {string} script Script run in a fresh Lambda-like process.
 * @param {Record<string, string>} [env] Additional environment variables.
 */
function runInLambda (script, env = {}) {
  const processEnv = { ...process.env, DD_TRACE_ENABLED: 'true', DD_INJECT_FORCE: 'true', ...env }
  processEnv.AWS_LAMBDA_FUNCTION_NAME = 'deferred-plugin-test'
  for (const key of ['DD_TRACE_DISABLED_INSTRUMENTATIONS', 'DD_TRACE_DISABLED_PLUGINS', 'DD_TRACE_AWS_LAMBDA_ENABLED',
    'DD_LAMBDA_HANDLER', 'LAMBDA_TASK_ROOT']) {
    if (env[key] === undefined) delete processEnv[key]
  }
  const result = spawnSync(process.execPath, ['--eval', `
    const assert = require('node:assert/strict')
    const pluginPath = ${JSON.stringify(pluginPath)}
    ${script}
  `], { encoding: 'utf8', timeout: 5000, env: processEnv })
  assert.strictEqual(result.status, 0, result.stderr)
}

describe('Lambda facade', () => {
  it('keeps the internal shim contract narrow', () => {
    assert.deepStrictEqual(Object.keys(lambda).sort(), [
      'getTraceHeaders',
      'reportInitFailure',
      'sendDistributionMetric',
      'sendDistributionMetricWithDate',
      'wrap',
    ])
  })

  it('does not expose a root Lambda entry point or declaration file', () => {
    assert.throws(() => require.resolve('../../../../lambda'), { code: 'MODULE_NOT_FOUND' })
    assert.throws(() => require.resolve('../../../../lambda.d.ts'), { code: 'MODULE_NOT_FOUND' })
  })

  it('is accessible from the selected tracer installation without a root entry point', () => {
    const tracerRequire = createRequire(require.resolve('../../../..'))
    assert.strictEqual(tracerRequire('./packages/dd-trace/src/lambda/facade'), require('../../src/lambda/facade'))
  })

  it('activates the invocation plugin when the facade is imported before the Lambda environment is available', () => {
    const script = `
      const assert = require('node:assert/strict')
      delete process.env.AWS_LAMBDA_FUNCTION_NAME
      delete process.env.DD_TRACE_DISABLED_INSTRUMENTATIONS
      delete process.env.DD_TRACE_DISABLED_PLUGINS
      delete process.env.DD_TRACE_AWS_LAMBDA_ENABLED
      const { wrap, getTraceHeaders } = require(${JSON.stringify(require.resolve('../../src/lambda/facade'))})
      process.env.AWS_LAMBDA_FUNCTION_NAME = 'early-facade-test'
      const tracer = require(${JSON.stringify(require.resolve('../../../..'))}).init({
        startupLogs: false,
        runtimeMetrics: false,
        remoteConfig: { enabled: false }
      })
      assert.strictEqual(tracer.scope().active(), null)
      const handler = wrap(() => {
        assert.ok(tracer.scope().active())
        assert.deepStrictEqual(Object.keys(getTraceHeaders()).sort(), [
          'x-datadog-parent-id', 'x-datadog-sampling-priority', 'x-datadog-trace-id'
        ])
        return 'done'
      })
      handler({}, {}).then(result => {
        assert.strictEqual(result, 'done')
        assert.strictEqual(tracer.scope().active(), null)
      }).catch(error => {
        console.error(error)
        process.exitCode = 1
      })
    `
    const result = spawnSync(process.execPath, ['--eval', script], {
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, DD_TRACE_ENABLED: 'true', DD_INJECT_FORCE: 'true' },
    })
    assert.strictEqual(result.status, 0, result.stderr)
  })

  it('loads the invocation plugin only once dd-trace wraps a handler', () => {
    runInLambda(`
      const tracer = ${tracerInit}
      // The released shim's automatic hook only monitors timeouts; it must not pay for the plugin.
      const monitored = require(${JSON.stringify(require.resolve('./fixtures/handler'))}).handler
      assert.ok(globalThis[Symbol.for('dd-trace')].lambda.originals.has(monitored), 'hook monitored the handler')
      assert.strictEqual(pluginPath in require.cache, false)

      const handler = ${facadeRequire}.wrap(() => {
        assert.ok(tracer.scope().active())
        return 'done'
      })
      assert.strictEqual(pluginPath in require.cache, true)
      handler({}, {}).then(result => assert.strictEqual(result, 'done')).catch(error => {
        console.error(error)
        process.exitCode = 1
      })
    `, { LAMBDA_TASK_ROOT: path.join(__dirname, 'fixtures'), DD_LAMBDA_HANDLER: 'handler.handler' })
  })

  it('activates the invocation plugin for a handler wrapped before tracer initialization', () => {
    runInLambda(`
      let tracer
      const handler = ${facadeRequire}.wrap(() => {
        assert.ok(tracer.scope().active())
        return 'done'
      })
      assert.strictEqual(pluginPath in require.cache, false)
      tracer = ${tracerInit}
      assert.strictEqual(pluginPath in require.cache, true)
      handler({}, {}).then(result => assert.strictEqual(result, 'done')).catch(error => {
        console.error(error)
        process.exitCode = 1
      })
    `)
  })

  for (const name of ['lambda', 'aws-lambda']) {
    it(`does not load the invocation plugin for wrapped handlers while plugin ${name} is disabled`, () => {
      runInLambda(`
        const tracer = ${tracerInit}
        const handler = ${facadeRequire}.wrap(() => {
          assert.strictEqual(tracer.scope().active(), null)
          return 'done'
        })
        assert.strictEqual(pluginPath in require.cache, false)
        handler({}, {}).then(result => assert.strictEqual(result, 'done')).catch(error => {
          console.error(error)
          process.exitCode = 1
        })
      `, { DD_TRACE_DISABLED_PLUGINS: name })
    })
  }

  it('returns no trace headers outside an active invocation', () => {
    assert.deepStrictEqual(lambda.getTraceHeaders(), {})
  })

  it('fails loudly on the entry points that land with the metrics pipeline', () => {
    assert.throws(() => lambda.sendDistributionMetric('m', 1), /not implemented yet/)
    assert.throws(() => lambda.sendDistributionMetricWithDate('m', 1, new Date()), /not implemented yet/)
    assert.throws(
      () => lambda.reportInitFailure({ error: new Error('x'), functionName: 'f', startTime: 0 }),
      /not implemented yet/
    )
  })
})
