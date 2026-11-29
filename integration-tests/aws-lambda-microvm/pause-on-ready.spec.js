'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')
const { setTimeout: sleep } = require('node:timers/promises')

const { FakeAgent, sandboxCwd, spawnProc, stopProc, useSandbox } = require('../helpers')

const FLUSH_INTERVAL_MS = 50
const FROZEN_WINDOW_MS = 20 * FLUSH_INTERVAL_MS
const SETTLE_MS = 10 * FLUSH_INTERVAL_MS

/**
 * @param {() => boolean} predicate
 * @param {string} description
 * @param {number} [timeoutMs]
 */
async function waitFor (predicate, description, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${description}`)
    await sleep(20)
  }
}

describe('AWS Lambda MicroVM pause on /ready', () => {
  let agent
  let proc

  useSandbox([], false, ['./integration-tests/aws-lambda-microvm'], undefined, { useCheckoutTracer: true })

  beforeEach(async () => {
    agent = await new FakeAgent().start()
  })

  afterEach(async () => {
    await stopProc(proc)
    await agent.stop()
  })

  it('exports nothing between /ready and /run and exports later spans under a new runtime id', async () => {
    /** @type {{ marker: string, runtimeId: string, phase: string }[]} */
    const received = []
    let phase = 'pre_ready'

    agent.on('message', ({ payload }) => {
      if (!Array.isArray(payload)) return
      for (const trace of payload) {
        for (const span of trace) {
          if (span.name !== 'microvm.marker') continue
          received.push({ marker: span.meta.marker, runtimeId: span.meta['runtime-id'], phase })
        }
      }
    })

    const cwd = sandboxCwd()
    proc = await spawnProc(path.join(cwd, 'aws-lambda-microvm', 'app.js'), {
      cwd,
      env: {
        AWS_LAMBDA_MICROVM_IMAGE_ARN: 'arn:aws:lambda:us-east-1:123456789012:microvm-image:test',
        DD_TRACE_AGENT_PORT: String(agent.port),
        DD_TRACE_FLUSH_INTERVAL: String(FLUSH_INTERVAL_MS),
        DD_RUNTIME_METRICS_ENABLED: 'false',
      },
    })

    const emit = async name => {
      const res = await fetch(`${proc.url}/marker?name=${name}`)
      assert.equal(res.status, 200)
    }
    const lifecycle = async step => {
      const res = await fetch(`${proc.url}/aws/lambda-microvms/runtime/v1/${step}`, { method: 'POST' })
      assert.equal(res.status, 200)
    }
    const markers = name => received.filter(entry => entry.marker === name)

    await emit('pre_ready')
    await waitFor(() => markers('pre_ready').length > 0, 'the pre_ready span')

    phase = 'frozen'
    await lifecycle('ready')
    await emit('frozen')
    await sleep(FROZEN_WINDOW_MS)

    phase = 'post_run'
    await lifecycle('run')
    await emit('post_run')
    await waitFor(() => markers('post_run').length > 0, 'the post_run span')
    await sleep(SETTLE_MS)

    const [preReady] = markers('pre_ready')
    const [postRun] = markers('post_run')

    assert.deepEqual(markers('pre_ready').map(entry => entry.phase), ['pre_ready'],
      'pre_ready is exported once, before /ready')
    assert.deepEqual(markers('frozen'), [], 'a span started while frozen is never exported')
    assert.deepEqual(markers('post_run').map(entry => entry.phase), ['post_run'],
      'post_run is exported once, after /run')
    assert.match(preReady.runtimeId, /^[0-9a-f-]{36}$/)
    assert.match(postRun.runtimeId, /^[0-9a-f-]{36}$/)
    assert.notEqual(postRun.runtimeId, preReady.runtimeId, '/run assigns a new runtime id')
  })
})
