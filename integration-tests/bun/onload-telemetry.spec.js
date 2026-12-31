'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')

const { gte } = require('semver')

const { FakeAgent, sandboxCwd, useSandbox } = require('../helpers')
const { BUN } = require('../helpers/bun')

const exec = promisify(execFile)
const runtime = process.env.DD_TEST_BUN || BUN

describe('Bun onLoad telemetry', function () {
  this.timeout(30_000)
  useSandbox()

  let supported
  let agent

  before(async () => {
    const { stdout } = await exec(runtime, ['-p', 'process.versions.bun'])
    supported = gte(stdout.trim(), '1.5.0')
    agent = await new FakeAgent().start()
  })

  after(async () => {
    await agent?.stop()
  })

  /**
   * @param {string[]} args
   * @param {boolean} [enabled]
   */
  async function collect (args, enabled = true) {
    const messages = []
    const receive = ({ payload }) => messages.push(payload)
    agent.on('telemetry', receive)
    try {
      const { stdout } = await exec(runtime, args, {
        cwd: sandboxCwd(),
        timeout: 20_000,
        env: {
          ...process.env,
          DD_TRACE_AGENT_URL: `http://127.0.0.1:${agent.port}`,
          DD_INSTRUMENTATION_TELEMETRY_ENABLED: String(enabled),
          DD_TRACE_STARTUP_LOGS: 'false',
        },
      })
      assert.match(stdout, /^ok$/m)
    } finally {
      agent.off('telemetry', receive)
    }
    if (!enabled) assert.deepStrictEqual(messages, [])
    else assert.ok(messages.some(message => message.request_type === 'app-started'))
    return messages
      .filter(message => message.request_type === 'app-integrations-change')
      .flatMap(message => message.payload.integrations)
      .filter(integration => integration.name === 'bun-onload')
  }

  for (const entry of ['dd-trace/bun', 'dd-trace/bun/register']) {
    it(`reports ${entry} once only on supported Bun`, async () => {
      const integrations = await collect(['--preload', entry, 'bun/init-telemetry.js'])
      const expected = { name: 'bun-onload', enabled: true, auto_enabled: false }
      assert.deepStrictEqual(integrations, supported ? [expected] : [])
    })
  }

  it('omits the loader on ordinary Bun', async () => {
    assert.deepStrictEqual(await collect(['bun/init-telemetry.js']), [])
  })

  it('omits the loader when registration is too late', async () => {
    assert.deepStrictEqual(await collect(['-e', `
      require('dd-trace')
      require('dd-trace/bun/register')
      require('./bun/init-telemetry.js')
    `]), [])
  })

  it('omits the loader when plugin installation throws', async () => {
    assert.deepStrictEqual(await collect(['-e', `
      process.versions.bun = '1.5.0'
      const runtime = require('dd-trace/packages/datadog-instrumentations/src/helpers/bun/runtime')
      let attempted = false
      runtime.getBun = () => ({ plugin () { attempted = true; throw new Error('registration failed') } })
      require('dd-trace/bun/register')
      if (!attempted) throw new Error('registration was not attempted')
      require('./bun/init-telemetry.js')
    `]), [])
  })

  it('respects telemetry opt-out', async () => {
    await collect(['--preload', 'dd-trace/bun', 'bun/init-telemetry.js'], false)
  })
})
