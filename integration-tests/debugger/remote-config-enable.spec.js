'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const { setTimeout: sleep } = require('node:timers/promises')
const { setup } = require('./utils')

const ACKNOWLEDGED = 2

describe('Dynamic Instrumentation', function () {
  const t = setup({
    testApp: 'target-app/basic.js',
    dependencies: ['fastify'],
    env: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: 'false' },
  })

  function applyRemoteConfig (sdkConfig) {
    const id = Math.random().toString(36).slice(2)
    const acknowledged = new Promise((resolve) => {
      t.agent.on('remote-config-ack-update', function handler (configId, version, state) {
        if (configId === id && state === ACKNOWLEDGED) {
          t.agent.removeListener('remote-config-ack-update', handler)
          resolve(id)
        }
      })
    })
    t.agent.addRemoteConfig({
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
    t.agent.removeRemoteConfig(id)
    while (true) {
      const [body] = await once(t.agent, 'remote-config-request')
      const states = body.client?.state?.config_states ?? []
      if (!states.some(state => state.id === id)) return
    }
  }

  async function countProbeOutputs () {
    let count = 0
    const onInput = ({ payload }) => {
      count += payload.length
    }
    t.agent.on('debugger-input', onInput)
    await t.request(t.breakpoint.url)
    await sleep(1000)
    t.agent.removeListener('debugger-input', onInput)
    return count
  }

  // Referenced by `remote` in supported-configurations.json and checked by CI.
  it('should apply and revert DD_DYNAMIC_INSTRUMENTATION_ENABLED from remote config', async () => {
    t.agent.addRemoteConfig(t.rcConfig)
    assert.strictEqual(await countProbeOutputs(), 0)

    const probeInstalled = t.waitForProbeStatus([t.rcConfig.config.id], 'INSTALLED')
    const id = await applyRemoteConfig({ DD_DYNAMIC_INSTRUMENTATION_ENABLED: 'true' })
    // The fake agent only sends configs when its targets version changes, unlike a real agent, which
    // also sends them for a newly subscribed product.
    t.agent.addRemoteConfig(t.rcConfig)
    await probeInstalled
    assert.strictEqual(await countProbeOutputs(), 1)

    await removeRemoteConfig(id)
    assert.strictEqual(await countProbeOutputs(), 0)
  })
})
