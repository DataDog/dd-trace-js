'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')
const { once } = require('node:events')
const { setTimeout: sleep } = require('node:timers/promises')

const { USER_REJECT, AUTO_KEEP } = require('../ext/priority')
const { FakeAgent, sandboxCwd, useSandbox, spawnProc, stopProc } = require('./helpers')

const ACKNOWLEDGED = 2

// Each test name is referenced by `remote` in supported-configurations.json and checked by CI.
describe('Remote Configuration settings', function () {
  this.timeout(30000)

  let cwd, agent, proc

  useSandbox(['express', 'winston'], false, [path.join(__dirname, 'remote-config-settings')])

  before(() => {
    cwd = sandboxCwd()
  })

  async function startApp (env = {}) {
    agent = await new FakeAgent().start()
    proc = await spawnProc(path.join(cwd, 'remote-config-settings', 'app.js'), {
      cwd,
      env: {
        DD_TRACE_AGENT_PORT: agent.port,
        DD_REMOTE_CONFIG_POLL_INTERVAL_SECONDS: 0.1,
        ...env,
      },
    })
  }

  afterEach(async () => {
    await stopProc(proc)
    await agent?.stop()
  })

  function applyRemoteConfig (sdkConfig) {
    const id = Math.random().toString(36).slice(2)
    const acknowledged = new Promise((resolve) => {
      agent.on('remote-config-ack-update', function handler (configId, version, state) {
        if (configId === id && state === ACKNOWLEDGED) {
          agent.removeListener('remote-config-ack-update', handler)
          resolve(id)
        }
      })
    })
    agent.addRemoteConfig({
      product: 'APM_TRACING',
      id,
      config: {
        service_target: { service: 'node', env: '*' },
        sdk_config: { config: sdkConfig },
      },
    })
    return acknowledged
  }

  async function removeRemoteConfig (id) {
    agent.removeRemoteConfig(id)
    while (true) {
      const [body] = await once(agent, 'remote-config-request')
      const states = body.client?.state?.config_states ?? []
      if (!states.some(state => state.id === id)) return
    }
  }

  function requestSpan (url, assertSpan, headers = {}) {
    return Promise.all([
      agent.assertMessageReceived(({ payload }) => {
        const span = payload.flat().find(span => span.name === 'express.request')
        assert.ok(span, 'express.request span should exist')
        assertSpan(span)
      }, 5000),
      fetch(new URL(url, proc.url), { headers }),
    ])
  }

  async function countRequestSpans (url) {
    let count = 0
    const onMessage = ({ payload }) => {
      count += payload.flat().filter(span => span.name === 'express.request').length
    }
    agent.on('message', onMessage)
    await fetch(new URL(url, proc.url))
    await sleep(1000)
    agent.removeListener('message', onMessage)
    return count
  }

  async function isLogInjected () {
    const response = await fetch(new URL('/log', proc.url))
    return (await response.json()).injected
  }

  async function countProfileUploads (ms) {
    let count = 0
    const onMessage = ({ files }) => {
      if (files) count++
    }
    agent.on('message', onMessage)
    await sleep(ms)
    agent.removeListener('message', onMessage)
    return count
  }

  function waitForProfileUploads (count, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      let received = 0
      const onMessage = ({ files }) => {
        if (files && ++received === count) {
          clearTimeout(timer)
          agent.removeListener('message', onMessage)
          resolve()
        }
      }
      const timer = setTimeout(() => {
        agent.removeListener('message', onMessage)
        reject(new Error(`Expected ${count} profile uploads within ${timeoutMs}ms, got ${received}`))
      }, timeoutMs)
      agent.on('message', onMessage)
    })
  }

  // Stopping or restarting the profiler uploads one final profile first.
  async function assertNoProfileUploads () {
    await sleep(500)
    assert.strictEqual(await countProfileUploads(1500), 0)
  }

  const assertSampling = (priority, ruleRate) => span => {
    assert.strictEqual(span.metrics._sampling_priority_v1, priority)
    assert.strictEqual(span.metrics['_dd.rule_psr'], ruleRate)
  }

  // The profiler is not supported on Windows.
  const profilerIt = process.platform === 'win32' ? it.skip : it

  it('should apply and revert DD_TRACE_SAMPLE_RATE from remote config', async () => {
    await startApp()
    await requestSpan('/hello', assertSampling(AUTO_KEEP, undefined))

    const id = await applyRemoteConfig({ DD_TRACE_SAMPLE_RATE: '0' })
    await requestSpan('/hello', assertSampling(USER_REJECT, 0))

    await removeRemoteConfig(id)
    await requestSpan('/hello', assertSampling(AUTO_KEEP, undefined))
  })

  it('should apply and revert DD_TRACE_SAMPLING_RULES from remote config', async () => {
    await startApp()
    await requestSpan('/hello', assertSampling(AUTO_KEEP, undefined))

    const id = await applyRemoteConfig({ DD_TRACE_SAMPLING_RULES: '[{"service":"node","sample_rate":0}]' })
    await requestSpan('/hello', assertSampling(USER_REJECT, 0))

    await removeRemoteConfig(id)
    await requestSpan('/hello', assertSampling(AUTO_KEEP, undefined))
  })

  it('should apply and revert DD_TAGS from remote config', async () => {
    await startApp()
    await requestSpan('/hello', span => assert.strictEqual(span.meta.team, undefined))

    const id = await applyRemoteConfig({ DD_TAGS: 'team:backend' })
    await requestSpan('/hello', span => assert.strictEqual(span.meta.team, 'backend'))

    await removeRemoteConfig(id)
    await requestSpan('/hello', span => assert.strictEqual(span.meta.team, undefined))
  })

  it('should apply and revert DD_TRACE_HEADER_TAGS from remote config', async () => {
    const headers = { 'x-test-header': 'present' }
    await startApp()
    await requestSpan('/hello', span => assert.strictEqual(span.meta['test.header'], undefined), headers)

    const id = await applyRemoteConfig({ DD_TRACE_HEADER_TAGS: 'x-test-header:test.header' })
    await requestSpan('/hello', span => assert.strictEqual(span.meta['test.header'], 'present'), headers)

    await removeRemoteConfig(id)
    await requestSpan('/hello', span => assert.strictEqual(span.meta['test.header'], undefined), headers)
  })

  it('should apply and revert DD_LOGS_INJECTION from remote config', async () => {
    await startApp({ DD_LOGS_INJECTION: 'false' })
    assert.strictEqual(await isLogInjected(), false)

    const id = await applyRemoteConfig({ DD_LOGS_INJECTION: 'true' })
    assert.strictEqual(await isLogInjected(), true)

    await removeRemoteConfig(id)
    assert.strictEqual(await isLogInjected(), false)
  })

  it('should apply and revert DD_TRACE_ENABLED from remote config', async () => {
    await startApp()
    assert.strictEqual(await countRequestSpans('/hello'), 1)

    const id = await applyRemoteConfig({ DD_TRACE_ENABLED: 'false' })
    assert.strictEqual(await countRequestSpans('/hello'), 0)

    await removeRemoteConfig(id)
    assert.strictEqual(await countRequestSpans('/hello'), 1)
  })

  profilerIt('should apply and revert DD_PROFILING_ENABLED from remote config', async () => {
    // Shortens the wait for an upload; the upload period isn't under test here.
    await startApp({ DD_PROFILING_ENABLED: 'false', DD_PROFILING_UPLOAD_PERIOD: '1' })
    assert.strictEqual(await countProfileUploads(1500), 0)

    const id = await applyRemoteConfig({ DD_PROFILING_ENABLED: 'true' })
    await waitForProfileUploads(1)

    await removeRemoteConfig(id)
    await assertNoProfileUploads()
  })

  profilerIt('should apply and revert DD_PROFILING_UPLOAD_PERIOD from remote config', async () => {
    await startApp({ DD_PROFILING_ENABLED: 'true', DD_PROFILING_UPLOAD_PERIOD: '60' })

    const id = await applyRemoteConfig({ DD_PROFILING_UPLOAD_PERIOD: '1' })
    // The restart's final profile, then a second one a period later.
    await waitForProfileUploads(2)

    await removeRemoteConfig(id)
    await assertNoProfileUploads()
  })
})
