'use strict'

const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')

const { assertObjectContains } = require('../helpers')
const { ERROR, UNACKNOWLEDGED } = require('../../packages/dd-trace/src/remote_config/apply_states')
const { setup } = require('./utils')

// The probed line runs this many times per request, which is far more than the budgets below allow
const LOOPS = 150
// Long enough for events emitted over the budget to reach the agent, if there were any
const QUIET_PERIOD_MS = 1000

/**
 * @typedef {object} ObservedProbe
 * @property {number} events - The number of events the probe emitted.
 * @property {Array<{ message?: string, debugger: { diagnostics: { probeVersion: number, status: string } } }>}
 *   diagnostics - The diagnostics the probe reported, in order.
 * @property {(status: string, version?: number) => Promise<void>} waitForStatus - Waits for the probe to report a
 *   status.
 */

/**
 * Record the events and diagnostics of a probe.
 *
 * @param {ReturnType<typeof setup>} t - The test environment.
 * @param {string} probeId - The probe id.
 * @returns {ObservedProbe}
 */
function observeProbe (t, probeId) {
  /** @type {Array<() => void>} */
  const listeners = []
  /** @type {ObservedProbe} */
  const probe = {
    events: 0,
    diagnostics: [],
    waitForStatus (status, version = 0) {
      return new Promise((resolve) => {
        const listener = () => {
          if (!hasStatus(status, version)) return
          listeners.splice(listeners.indexOf(listener), 1)
          resolve()
        }
        listeners.push(listener)
        listener()
      })
    },
  }

  /**
   * @param {string} status
   * @param {number} version
   */
  function hasStatus (status, version) {
    return probe.diagnostics.some(({ debugger: { diagnostics } }) =>
      diagnostics.status === status && diagnostics.probeVersion === version
    )
  }

  t.agent.on('debugger-diagnostics', ({ payload }) => {
    for (const event of payload) {
      if (event.debugger.diagnostics.probeId === probeId) probe.diagnostics.push(event)
    }
    for (const listener of [...listeners]) listener()
  })
  t.agent.on('debugger-input', ({ payload }) => {
    for (const { debugger: { snapshot } } of payload) {
      if (snapshot.probe.id === probeId) probe.events++
    }
  })

  return probe
}

/**
 * @param {ObservedProbe} probe - The probe.
 * @param {number} [version] - Only the statuses of this probe version.
 */
function statusesOf (probe, version = 0) {
  return probe.diagnostics
    .filter(({ debugger: { diagnostics } }) => diagnostics.probeVersion === version)
    .map(({ debugger: { diagnostics } }) => diagnostics.status)
}

describe('Dynamic Instrumentation', function () {
  const t = setup({ testApp: 'target-app/budget.js', dependencies: ['fastify'] })

  describe('budget', function () {
    /**
     * Install a probe and observe it.
     *
     * @param {object} overrides - The probe config overrides.
     */
    async function installProbe (overrides) {
      const rcConfig = t.generateRemoteConfig(overrides)
      const probe = observeProbe(t, rcConfig.config.id)
      t.agent.addRemoteConfig(rcConfig)
      await probe.waitForStatus('INSTALLED')
      return { probe, probeId: rcConfig.config.id, rcConfig }
    }

    it('should emit exactly the limit of a total budget, and report once that it is exceeded', async function () {
      const { probe, probeId } = await installProbe({ budget: { limit: 5, unit: 'TOTAL' } })

      await t.request(`/budget/${LOOPS}`)
      await t.request(`/budget/${LOOPS}`)
      await probe.waitForStatus('BUDGET_EXCEEDED')
      await delay(QUIET_PERIOD_MS)

      assert.strictEqual(probe.events, 5)
      assert.deepStrictEqual(statusesOf(probe), ['RECEIVED', 'INSTALLED', 'EMITTING', 'BUDGET_EXCEEDED'])
      assertObjectContains(probe.diagnostics[3], {
        ddsource: 'dd_debugger',
        message: `Probe ${probeId} has exceeded its budget of 5 events (TOTAL).`,
        debugger: { diagnostics: { probeId, probeVersion: 0, status: 'BUDGET_EXCEEDED' } },
      })
    })

    it('should apply a budget per hour by default', async function () {
      const { probe, probeId } = await installProbe({ budget: { limit: 5 } })

      await t.request(`/budget/${LOOPS}`)
      await probe.waitForStatus('BUDGET_EXCEEDED')
      await delay(QUIET_PERIOD_MS)

      assert.strictEqual(probe.events, 5)
      assert.strictEqual(
        probe.diagnostics.at(-1)?.message,
        `Probe ${probeId} has exceeded its budget of 5 events (HOUR).`
      )
    })

    it('should not limit a probe without a budget to fewer events than the default budget', async function () {
      // Shows that the other tests observe the budget, rather than another limit
      const { probe } = await installProbe({})

      await t.request(`/budget/${LOOPS}`)
      await delay(QUIET_PERIOD_MS)

      assert.ok(probe.events > 5, `the probe emitted ${probe.events} events`)
      assert.deepStrictEqual(statusesOf(probe), ['RECEIVED', 'INSTALLED', 'EMITTING'])
    })

    it('should apply the budget to snapshot probes', async function () {
      const { probe } = await installProbe({ captureSnapshot: true, budget: { limit: 2, unit: 'TOTAL' } })

      // A snapshot probe emits once per trace at most, and each request is a trace
      for (let i = 0; i < 4; i++) {
        await t.request(`/budget/${LOOPS}`)
      }
      await probe.waitForStatus('BUDGET_EXCEEDED')
      await delay(QUIET_PERIOD_MS)

      assert.strictEqual(probe.events, 2)
    })

    it('should apply the budget to probes with a condition', async function () {
      const { probe } = await installProbe({
        when: { dsl: 'iteration >= 0', json: { ge: [{ ref: 'iteration' }, 0] } },
        budget: { limit: 3, unit: 'TOTAL' },
      })

      await t.request(`/budget/${LOOPS}`)
      await probe.waitForStatus('BUDGET_EXCEEDED')
      await delay(QUIET_PERIOD_MS)

      assert.strictEqual(probe.events, 3)
    })

    it('should give a new version of the probe a new budget', async function () {
      const { probe, rcConfig } = await installProbe({ budget: { limit: 5, unit: 'TOTAL' } })

      await t.request(`/budget/${LOOPS}`)
      await probe.waitForStatus('BUDGET_EXCEEDED')
      await delay(QUIET_PERIOD_MS)
      assert.strictEqual(probe.events, 5)

      rcConfig.config.version++
      t.agent.updateRemoteConfig(rcConfig.id, rcConfig.config)
      await probe.waitForStatus('INSTALLED', 1)
      await t.request(`/budget/${LOOPS}`)
      await probe.waitForStatus('BUDGET_EXCEEDED', 1)
      await delay(QUIET_PERIOD_MS)

      assert.strictEqual(probe.events, 10)
      assert.deepStrictEqual(statusesOf(probe, 1), ['RECEIVED', 'INSTALLED', 'EMITTING', 'BUDGET_EXCEEDED'])
    })

    it('should not install a probe with an invalid budget', async function () {
      const rcConfig = t.generateRemoteConfig({ budget: { limit: 0, unit: 'HOUR' } })
      const probeId = rcConfig.config.id
      const probe = observeProbe(t, probeId)
      const rejected = new Promise((resolve) => {
        t.agent.on('remote-config-ack-update', (id, version, state, error) => {
          if (id === rcConfig.id && state !== UNACKNOWLEDGED) resolve({ state, error })
        })
      })

      t.agent.addRemoteConfig(rcConfig)
      const [{ state, error }] = await Promise.all([rejected, probe.waitForStatus('ERROR')])
      await t.request(`/budget/${LOOPS}`)
      await delay(QUIET_PERIOD_MS)

      assert.strictEqual(state, ERROR)
      assert.match(error, /^Error: Invalid budget limit 0: it must be an integer above 0/)
      assert.deepStrictEqual(statusesOf(probe), ['RECEIVED', 'ERROR'])
      assertObjectContains(probe.diagnostics[1], {
        debugger: {
          diagnostics: {
            exception: {
              message: `Invalid budget limit 0: it must be an integer above 0 (probe: ${probeId}, version: 0)`,
            },
          },
        },
      })
      assert.strictEqual(probe.events, 0)
    })
  })
})
