'use strict'

const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const path = require('node:path')

const { BUN } = require('../helpers/bun')
const { FakeAgent, useSandbox, sandboxCwd } = require('../helpers')

/**
 * Spawn a file under the Bun runtime inside the test sandbox.
 *
 * @param {string} filename - Path relative to the sandbox root
 * @param {Record<string, string>} [env]
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
function runBun (filename, env = {}) {
  const cwd = sandboxCwd()

  return new Promise((resolve, reject) => {
    const proc = spawn(BUN, [path.join(cwd, filename)], {
      cwd,
      stdio: 'pipe',
      env: {
        ...process.env,
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
        ...env,
      },
    })

    let stdout = ''
    let stderr = ''

    proc.stdout.on('data', (data) => { stdout += data })
    proc.stderr.on('data', (data) => { stderr += data })
    proc.once('error', reject)
    proc.once('exit', (code) => resolve({ code, stdout, stderr }))
  })
}

/**
 * @param {{ code: number | null, stdout: string, stderr: string }} result
 */
function assertBunSuccess (result) {
  const { code, stdout, stderr } = result

  assert.strictEqual(code, 0, `Process exited with code ${code}.\nstdout: ${stdout}\nstderr: ${stderr}`)
  assert.ok(stdout.includes('ok'), `Expected "ok" in stdout, got: ${stdout}`)
}

describe('Bun runtime smoke tests', function () {
  this.timeout(30_000)

  useSandbox(['express'])
  let agent

  before(async function () {
    agent = await new FakeAgent().start()
  })

  after(async () => {
    await agent?.stop()
  })

  describe('init order compatibility', () => {
    it('should load OpenFeature only on first access after importing dd-trace/init.js', async () => {
      assertBunSuccess(await runBun('bun/init-esm-openfeature.mjs', {
        DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_BASE_URL: `http://127.0.0.1:${agent.port}`,
      }))
    })

    it('should init tracer via CJS require', async function () {
      assertBunSuccess(await runBun('bun/init-cjs.js'))
    })

    it('should init tracer after ESM JSON import (issue #7480)', async function () {
      assertBunSuccess(await runBun('bun/init-esm-json-import.mjs'))
    })

    it('should init tracer when ESM imports dd-trace before package.json', async function () {
      assertBunSuccess(await runBun('bun/init-esm-dd-trace-first.mjs'))
    })

    it('should init tracer when CJS requires package.json before init', async function () {
      assertBunSuccess(await runBun('bun/init-cjs-json-before-init.js'))
    })

    it('should init tracer when CJS requires package.json after init', async function () {
      assertBunSuccess(await runBun('bun/init-cjs-json-after-init.js'))
    })
  })

  it('should send trace payload with Bun runtime header', async () => {
    const messagePromise = agent.assertMessageReceived(({ headers, payload }) => {
      assert.strictEqual(headers['datadog-meta-lang-interpreter'], 'JavaScriptCore')
      assert.ok(Array.isArray(payload), 'Expected trace payload array')
      assert.ok(payload.length > 0, 'Expected at least one trace')
    }, 20_000)

    const [bunResult] = await Promise.all([
      runBun('bun/export-span.js', {
        DD_TRACE_AGENT_URL: `http://127.0.0.1:${agent.port}`,
      }),
      messagePromise,
    ])

    assertBunSuccess(bunResult)
  })

  it('should not crash when agent is unavailable', async () => {
    assertBunSuccess(await runBun('bun/init-agent-unavailable.js'))
  })

  it('should emit app-started telemetry under Bun', async () => {
    const telemetryPromise = agent.assertTelemetryReceived({
      requestType: 'app-started',
      timeout: 20_000,
      fn: ({ payload }) => {
        assert.strictEqual(payload.application.language_name, 'nodejs')
        assert.strictEqual(payload.application.runtime_name, 'bun')
        assert.match(payload.application.runtime_version, /^\d+\.\d+\.\d+/)
      },
    })

    const [bunResult] = await Promise.all([
      runBun('bun/init-telemetry.js', {
        DD_TRACE_AGENT_URL: `http://127.0.0.1:${agent.port}`,
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'true',
      }),
      telemetryPromise,
    ])

    assertBunSuccess(bunResult)
  })

  it('should preserve async context across promises and timers', async () => {
    const messagePromise = agent.assertMessageReceived(({ payload }) => {
      const spans = payload.flat()
      const parentSpan = spans.find(span => span.name === 'bun.parent')
      const promiseChildSpan = spans.find(span => span.name === 'bun.promise.child')
      const timerChildSpan = spans.find(span => span.name === 'bun.timer.child')

      assert.ok(parentSpan, 'Expected bun.parent span')
      assert.ok(promiseChildSpan, 'Expected bun.promise.child span')
      assert.ok(timerChildSpan, 'Expected bun.timer.child span')
      assert.strictEqual(promiseChildSpan.trace_id.toString(), parentSpan.trace_id.toString())
      assert.strictEqual(promiseChildSpan.parent_id.toString(), parentSpan.span_id.toString())
      assert.strictEqual(timerChildSpan.trace_id.toString(), parentSpan.trace_id.toString())
      assert.strictEqual(timerChildSpan.parent_id.toString(), parentSpan.span_id.toString())
    }, 20_000)

    const [bunResult] = await Promise.all([
      runBun('bun/async-context.js', {
        DD_TRACE_AGENT_URL: `http://127.0.0.1:${agent.port}`,
      }),
      messagePromise,
    ])

    assertBunSuccess(bunResult)
  })

  it('should propagate trace context across HTTP client and server spans', async () => {
    const messagePromise = agent.assertMessageReceived(({ payload }) => {
      const spans = payload.flat()
      const clientSpan = spans.find(span => span.name === 'http.request')
      const serverSpan = spans.find(span => span.name === 'web.request')

      assert.ok(clientSpan, 'Expected http.request span')
      assert.ok(serverSpan, 'Expected web.request span')
      assert.strictEqual(serverSpan.trace_id.toString(), clientSpan.trace_id.toString())
      assert.strictEqual(serverSpan.parent_id.toString(), clientSpan.span_id.toString())
      assert.strictEqual(clientSpan.meta['span.kind'], 'client')
      assert.strictEqual(serverSpan.meta['span.kind'], 'server')
    }, 20_000)

    const [bunResult] = await Promise.all([
      runBun('bun/http-instrumentation.js', {
        DD_TRACE_AGENT_URL: `http://127.0.0.1:${agent.port}`,
      }),
      messagePromise,
    ])

    assertBunSuccess(bunResult)
  })

  it('should auto-instrument Express routes', async () => {
    const messagePromise = agent.assertMessageReceived(({ payload }) => {
      const spans = payload.flat()
      const expressSpan = spans.find(span => span.name === 'express.request')

      assert.ok(expressSpan, 'Expected express.request span')
      assert.strictEqual(expressSpan.resource, 'GET /user/:id')
      assert.strictEqual(expressSpan.meta.component, 'express')
      assert.strictEqual(expressSpan.meta['http.route'], '/user/:id')
      assert.strictEqual(expressSpan.meta['http.status_code'], '200')
    }, 20_000)

    const [bunResult] = await Promise.all([
      runBun('bun/express-instrumentation.js', {
        DD_TRACE_AGENT_URL: `http://127.0.0.1:${agent.port}`,
      }),
      messagePromise,
    ])

    assertBunSuccess(bunResult)
  })

  describe('Dynamic Instrumentation', () => {
    const ACKNOWLEDGED = 2
    const DIAGNOSTIC = 'DATADOG TRACER DIAGNOSTIC - Live Debugger/Dynamic Instrumentation is disabled, ' +
      'because it is not supported on Bun.'

    // A dedicated agent keeps the Remote Config files added by a test away from the other tests
    let diAgent
    let remoteConfigRequests

    beforeEach(async () => {
      diAgent = await new FakeAgent().start()
      remoteConfigRequests = []
      diAgent.on('remote-config-request', (request) => remoteConfigRequests.push(request))
    })

    afterEach(async () => {
      await diAgent?.stop()
    })

    /**
     * @param {Record<string, string>} [env]
     * @returns {Promise<void>}
     */
    async function assertDynamicInstrumentationSkipped (env) {
      const result = await runBun('bun/dynamic-instrumentation.js', {
        DD_TRACE_AGENT_URL: `http://127.0.0.1:${diAgent.port}`,
        DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS: '0.1',
        DD_TRACE_STARTUP_LOGS: 'true',
        ...env,
      })

      assertBunSuccess(result)
      const output = result.stdout + result.stderr
      assert.strictEqual(output.split(DIAGNOSTIC).length - 1, 1, `Expected the diagnostic once, got: ${output}`)
      assert.ok(remoteConfigRequests.length > 0, 'Expected Remote Config requests')
      for (const { client: { products } } of remoteConfigRequests) {
        assert.ok(products.includes('APM_TRACING'), `Expected APM_TRACING in ${products}`)
        assert.ok(!products.includes('LIVE_DEBUGGING'), `Expected no LIVE_DEBUGGING in ${products}`)
      }
    }

    it('should not start when enabled by DD_DYNAMIC_INSTRUMENTATION_ENABLED', async () => {
      await assertDynamicInstrumentationSkipped({ DD_DYNAMIC_INSTRUMENTATION_ENABLED: 'true' })
    })

    it('should not start when enabled by Remote Config', async () => {
      diAgent.addRemoteConfig({
        product: 'APM_TRACING',
        id: 'enable-dynamic-instrumentation',
        config: {
          sdk_config: {
            config: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: 'true' },
          },
        },
      })

      await assertDynamicInstrumentationSkipped()

      // Only requests sent after the config was applied would subscribe to probes
      const isAcknowledged = remoteConfigRequests.some(({ client: { state } }) => state.config_states.some(
        ({ id, apply_state: applyState }) => id === 'enable-dynamic-instrumentation' && applyState === ACKNOWLEDGED
      ))
      assert.ok(isAcknowledged,
        'Expected the Remote Config enabling Live Debugger/Dynamic Instrumentation to be acknowledged')
    })
  })
})
